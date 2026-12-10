from __future__ import annotations

import json
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from PySide6.QtCore import QObject, QTimer, Signal

from . import _native
from .adapters import gis, network
from .jobs import Jobs
from .state import HISTORY_ID, Layer, initial_state
from .storage import SESSION_FILENAME, SessionRepository


@dataclass(frozen=True)
class ExportRequest:
    batch: _native.ExportBatch
    names: tuple[str, ...]
    bbox: tuple[float, ...] | None
    filters: str
    history: bool = False


class ApplicationService(QObject):
    changed = Signal()
    rendered = Signal(object)
    failed = Signal(str)
    message = Signal(str)
    ready = Signal()
    session_found = Signal(object)
    session_restored = Signal()
    restoring_changed = Signal(bool)

    def __init__(self, parent=None, repository=None):
        super().__init__(parent)
        self.engine = _native.Engine()
        self.state = initial_state()
        self.repository = repository or SessionRepository()
        self.jobs = Jobs(self)
        self.jobs.failed.connect(self.failed)
        self.selections = {}
        self.render_cache = {}
        self.undo = []
        self.redo = []
        self.edits = deque()
        self.edit_busy = False
        self.draft_committing = False
        self.save_pending = False
        self.initialized = False
        self.restoring = False
        self.strings = {}
        self.save_timer = QTimer(self)
        self.save_timer.setSingleShot(True)
        self.save_timer.setInterval(750)
        self.save_timer.timeout.connect(self.save)
        self.version_timer = QTimer(self)
        self.version_timer.setSingleShot(True)
        self.version_timer.timeout.connect(self._save_periodic_version)
        self.render_timer = QTimer(self)
        self.render_timer.setSingleShot(True)
        self.render_timer.setInterval(180)
        self.render_timer.timeout.connect(self.render)

    def text(self, key, **values):
        return self.strings.get(key, key).format(**values)

    def start(self):
        def read(token):
            return self._build_session(self.repository.read() or (initial_state(), {}), token)

        def done(session):
            self._install_session(session)
            self.ready.emit()
            self.render()

        def failure(error):
            self._session_error(error)
            # Do not overwrite an unreadable session with a new empty session.
            self.ready.emit()
        self.jobs.submit("startup", read, done, failure)

    @staticmethod
    def _build_session(session, token):
        state, datasets = session
        engine = _native.Engine()
        for layer in state.layers:
            if layer.kind != "tile":
                engine.register(layer.id, json.dumps(datasets.get(layer.id, []), ensure_ascii=False,
                                                     allow_nan=False), token)
        return state, engine

    def _install_session(self, session):
        self.state, self.engine = session
        self.initialized = True
        self.selections.clear()
        self.render_cache.clear()
        self.undo.clear()
        self.redo.clear()

    def _session_error(self, error):
        self.failed.emit(f"{self.text('session_restore_failed')}\n{error}")

    def open_paths(self, paths):
        paths = [Path(path) for path in paths]
        if not paths or self.restoring:
            return

        def inspect(token):
            inputs = []
            for path in paths:
                token.check()
                suffix = path.suffix.lower()
                if suffix in {".zip", ".shp"}:
                    inputs.append((path, None))
                    continue
                is_json = suffix in {".json", ".geojson"}
                try:
                    payload = self.repository.read_json(path)
                except (OSError, ValueError) as error:
                    if path.name.casefold() == SESSION_FILENAME:
                        return True, error
                    inputs.append((path, error if is_json else None))
                    continue
                if self.repository.is_session(payload):
                    return True, payload
                inputs.append((path, payload if is_json else None))
            return False, inputs

        def done(result):
            is_session, value = result
            if is_session:
                if len(paths) != 1:
                    self.failed.emit(self.text("session_open_single"))
                elif isinstance(value, Exception):
                    self._session_error(value)
                else:
                    self.session_found.emit(value)
                return
            for path, payload in value:
                self.load(path, geojson=payload)

        self.jobs.submit("open", inspect, done)

    def restore_session(self, payload):
        self._restore_session(lambda: payload, "open-session")

    def restore_version(self, path):
        self._restore_session(lambda: self.repository.read_json(path), "restore-version")

    def _restore_session(self, read, reason):
        def prepare(token):
            return self._build_session(self.repository.decode(read()), token)

        def install(session):
            self._install_session(session)
            self.save_pending = True
            self.session_restored.emit()

        self._protected_operation(reason, install, prepare=prepare, failed=self._session_error)

    def _protected_operation(self, reason, apply, *, prepare=None, failed=None):
        if self.restoring:
            return
        self.restoring = True
        self.restoring_changed.emit(True)

        def resume():
            self.restoring = False
            self.restoring_changed.emit(False)
            if self.save_pending:
                self.save_timer.start()
            self.render_timer.start()

        def done(result):
            try:
                apply(result)
            finally:
                resume()

        def failure(error):
            resume()
            if failed:
                failed(error)
            else:
                self.failed.emit(str(error))

        def begin():
            # Drain workers before capturing the complete pre-operation state.
            if self.jobs.inflight or self.edit_busy:
                QTimer.singleShot(50, begin)
                return
            try:
                snapshot = self._capture_session() if self.initialized else None
            except Exception as error:
                failure(f"{self.text('version_save_failed')}\n{error}")
                return

            def checkpoint(token):
                result = prepare(token) if prepare else None
                if snapshot is not None:
                    try:
                        data = self._encode_session(snapshot, token)
                        self.repository.write_version(data, reason, token)
                    except Exception as error:
                        raise ValueError(f"{self.text('version_save_failed')}\n{error}") from error
                return result

            self.jobs.submit("checkpoint", checkpoint, done, failure)

        begin()

    def touch(self, render=True, notify=True):
        if notify:
            self.changed.emit()
        if self.initialized:
            self.save_pending = True
            self.save_timer.start()
        if render:
            self.render_timer.start()

    def save(self):
        if not self.initialized or self.restoring:
            return
        if self.jobs.running("save") or self.edit_busy:
            self.save_timer.start()
            return
        snapshot = self._capture_session()
        self.version_timer.stop()
        self.save_pending = False

        def write(token):
            data = self._encode_session(snapshot, token)
            self.repository.write_data(data, token)
            try:
                return self.repository.write_periodic_version(data, token), None
            except (OSError, ValueError) as error:
                return None, str(error)

        def done(result):
            next_version_ms, version_error = result
            if next_version_ms is not None:
                self.version_timer.start(next_version_ms)
            if self.save_pending:
                self.save_timer.start()
            else:
                self.message.emit(self.text("session_saved", path=self.repository.path))
            if version_error is not None:
                self.failed.emit(f"{self.text('version_save_failed')}\n{version_error}")

        def failed(error):
            self.save_pending = True
            self.failed.emit(f"{self.text('session_save_failed')}\n{error}")
        self.jobs.submit("save", write, done, failed)

    def _save_periodic_version(self):
        if self.restoring:
            self.version_timer.start(750)
        else:
            self.save()

    def _capture_session(self):
        metadata = self.state.metadata()
        datasets = {layer.id: self.engine.capture(layer.id) for layer in self.state.layers
                    if layer.kind != "tile" and layer.id != HISTORY_ID}
        return metadata, datasets

    def _encode_session(self, snapshot, token):
        metadata, datasets = snapshot
        features = {key: json.loads(dataset.geojson(token))["features"] for key, dataset in datasets.items()}
        features[HISTORY_ID] = [
            {**feature, "id": f'{item["id"]}:{feature["id"]}'}
            for item in metadata["history"] for feature in item["geojson"]["features"]
        ]
        return self.repository.encode(metadata, features, token)

    def add_features(self, name, features, source=None):
        layer = Layer(name=name, source=source)

        def register(token):
            self.engine.register(layer.id, json.dumps(features, ensure_ascii=False), token)
            return layer
        self.jobs.submit(f"add:{layer.id}", register, self._added)

    def load(self, path, *, geojson=None):
        path = Path(path)
        layer = Layer(name=path.name, source=str(path.resolve()))

        def read(token):
            if isinstance(geojson, Exception):
                raise geojson
            features = gis.load(path, token) if geojson is None else gis.geojson_features(geojson, token)
            self.engine.register(layer.id, json.dumps(features, ensure_ascii=False), token)
            return layer
        self.jobs.submit(f"add:{layer.id}", read, self._added)

    def _added(self, layer):
        self.state.layers.append(layer)
        self.state.selected = layer.id
        if layer.source:
            self.state.registered_sources = [layer.source, *[s for s in self.state.registered_sources if s != layer.source]]
            self.state.last_directory = str(Path(layer.source).parent)
        self.touch()
        if layer.kind == "data":
            self.message.emit(self.text("msg_load_success", count=self.engine.capture(layer.id).count))

    def fetch_osm(self):
        if not self.state.bbox:
            raise ValueError(self.text("msg_bbox_warn"))
        bbox = list(self.state.bbox)
        layer = Layer("OSM")

        def fetch(token):
            features = network.fetch(bbox, token)
            self.engine.register(layer.id, json.dumps(features, ensure_ascii=False), token)
            return layer
        if not self.jobs.running("osm"):
            self.jobs.submit("osm", fetch, self._added)

    def render(self):
        if not self.initialized or self.restoring:
            return
        layers = [Layer(**vars(layer)) for layer in self.state.layers]
        snapshots = {layer.id: self.engine.capture(layer.id) for layer in layers if layer.kind != "tile"}
        selected = self.state.selected
        options = dict(self.state.filter)
        filter_key = json.dumps(options, sort_keys=True)
        previous_cache = dict(self.render_cache)
        previous_selections = dict(self.selections)
        bbox = self.state.bbox
        history = [{"id": h["id"], "name": h["name"], "bbox": h["bbox"]} for h in self.state.history]

        def compute(token):
            selections, rendered, cache = {}, [], {}
            for layer in layers:
                token.check()
                if layer.kind == "tile":
                    rendered.append({**vars(layer), "geojson": None})
                    continue
                key = (layer.revision, filter_key)
                previous = previous_cache.get(layer.id)
                unchanged = previous is not None and previous[:2] == key and layer.id in previous_selections
                selection = previous_selections[layer.id] if unchanged else snapshots[layer.id].select(filter_key, token)
                selections[layer.id] = selection
                send_geometry = layer.visible and (not unchanged or not previous[2])
                rendered.append({**vars(layer), "geojson": selection.geojson(token) if send_geometry else None})
                cache[layer.id] = (*key, layer.visible)
            token.check()
            return selections, cache, {"layers": rendered, "selected": selected, "bbox": bbox, "history": history}

        def done(result):
            self.selections, self.render_cache, payload = result
            self.rendered.emit(payload)
        self.jobs.submit("render", compute, done)

    def set_bbox(self, bbox):
        if bbox is not None:
            _native.validate_bbox(bbox)
        self.state.bbox = bbox
        if self.state.filter.get("bbox") is not None:
            self.state.filter["bbox"] = bbox
        self.touch()

    def remove_layer(self, layer_id):
        layer = self.state.layer(layer_id)
        if not layer or layer.kind == "history":
            return
        self._protected_operation("remove-layer", lambda _: self._remove_layer(layer))

    def _remove_layer(self, layer):
        layer_id = layer.id
        self.state.layers.remove(layer)
        for history in (self.undo, self.redo):
            history[:] = [entry for entry in history if entry[0] != layer_id]
        self.edits = deque(edit for edit in self.edits if edit[0] != layer_id)
        if layer.kind != "tile":
            self.engine.remove(layer_id)
        self.selections.pop(layer_id, None)
        if self.state.selected == layer_id:
            self.state.selected = None
        self.touch()

    def edit(self, layer_id, feature):
        layer = self.state.layer(layer_id)
        if not layer or layer.kind != "data":
            raise ValueError(self.text("editable_layer_required"))

        def record(old):
            self.undo.append((layer_id, old))
            self.redo.clear()
        self._queue_edit(layer_id, [feature] if isinstance(feature, dict) else feature, record)

    def _queue_edit(self, layer_id, features, record):
        self.edits.append((layer_id, features, record))
        self._next_edit()

    def _next_edit(self):
        if self.edit_busy or not self.edits:
            return
        self.edit_busy = True
        layer_id, features, record = self.edits.popleft()

        def update(token):
            return json.loads(self.engine.edit_many(layer_id, json.dumps(features, ensure_ascii=False), token))

        def finish(old):
            layer = self.state.layer(layer_id)
            if layer:
                layer.revision += 1
                record(old)
                self.touch()
            self.edit_busy = False
            self._next_edit()

        def failure(error):
            self.edit_busy = False
            if str(error) == "cancelled":
                self.edits.clear()
                self.message.emit(self.text("operation_cancelled"))
            elif self.state.layer(layer_id) is not None:
                self.failed.emit(str(error))
            self.changed.emit()
            self._next_edit()
        self.jobs.submit("edit", update, finish, failure, lambda: failure("cancelled"))

    def undo_edit(self):
        self._apply_edit_history(self.undo, self.redo)

    def redo_edit(self):
        self._apply_edit_history(self.redo, self.undo)

    def _apply_edit_history(self, source, destination):
        if self.restoring or self.edit_busy or self.edits or not source:
            return
        layer_id, features = source[-1]

        def record(old):
            source.pop()
            destination.append((layer_id, old))

        self._queue_edit(layer_id, features, record)

    def add_map(self, name, url, attribution):
        item = {"name": name, "url": url, "attribution": attribution}
        self.state.registered_maps = [item, *[value for value in self.state.registered_maps if value["url"] != url]]
        self.state.layers.append(Layer(name, kind="tile", url=url, attribution=attribution))
        self.touch()

    def delete_history(self, ids):
        if any(item["id"] in ids for item in self.state.history):
            self._protected_operation("delete-history", lambda _: self._delete_history(ids))

    def _delete_history(self, ids):
        self.state.history = [item for item in self.state.history if item["id"] not in ids]
        self.state.selected_history = None
        self.state.bbox = None
        self.state.filter["bbox"] = None
        self.rebuild_history()

    def discard_draft(self):
        if self.draft_committing or not self.state.draft.get("points"):
            return

        def discard(_):
            self.state.draft = {"points": [], "segments": []}
            self.touch()

        self._protected_operation("discard-draft", discard)

    def finish_draft(self, name):
        name = name.strip()
        if not name or self.draft_committing or self.restoring:
            return
        original = self.state.draft
        segments = original.get("segments", [])
        if not segments:
            return
        layer = Layer(name)
        features = []
        for index, segment in enumerate(segments):
            structure = segment.get("structure", "ground")
            props = {
                "name": name, "railway": "rail", "_manual_segment": True,
                "_manual_line_id": layer.id, "_manual_line_order": index,
                "layer": {"ground": "0", "bridge": "1", "tunnel": "-1"}[structure],
            }
            if structure != "ground":
                props["bridge" if structure == "bridge" else "tunnel"] = "yes"
            features.append({"type": "Feature", "id": uuid4().hex, "properties": props,
                             "geometry": {"type": "LineString", "coordinates": segment["coordinates"]}})
        self.draft_committing = True
        self.changed.emit()

        def register(token):
            self.engine.register(layer.id, json.dumps(features, ensure_ascii=False), token)

        def done(_):
            self.draft_committing = False
            if self.state.draft is original:
                self.state.draft = {"points": [], "segments": []}
            self.undo.append((layer.id, [{"id": feature["id"], "geometry": None} for feature in features]))
            self.redo.clear()
            self._added(layer)

        def failed(error):
            self.draft_committing = False
            self.changed.emit()
            if error is not None:
                self.failed.emit(str(error))

        self.jobs.submit(f"add:{layer.id}", register, done, failed, lambda: failed(None))

    def prepare_export(self, history_id=None):
        if self.edit_busy or self.edits:
            raise ValueError(self.text("pending_edits"))
        if history_id is not None:
            item = next((item for item in self.state.history if item["id"] == history_id), None)
            if item is None:
                raise ValueError(self.text("history_selection_required"))
            bbox = tuple(item["bbox"])
            batch = _native.ExportBatch.from_history(json.dumps(item["geojson"], ensure_ascii=False), bbox)
            return ExportRequest(batch, (item["name"],), bbox, "{}", True)
        layers = [layer for layer in self.state.layers if layer.kind == "data" and layer.visible]
        bbox = tuple(self.state.bbox) if self.state.bbox else None
        filters = json.dumps(self.state.filter, ensure_ascii=False)
        batch = self.engine.prepare_export([layer.id for layer in layers], filters, bbox)
        return ExportRequest(batch, tuple(layer.name for layer in layers), bbox, filters)

    def export(self, path, format, options, request):
        if not request.names:
            raise ValueError(self.text("export_no_targets"))
        if request.bbox is None:
            raise ValueError(self.text("export_bbox_missing"))
        if self.jobs.running("export"):
            raise ValueError(self.text("export_running"))
        options = {**options, "name": Path(path).stem}
        retain_existing = options.pop("retain_existing", False) and format == "nrclip"

        def convert(token):
            data, geojson = request.batch.export(format, json.dumps(options), token)
            geojson = json.loads(geojson)
            token.check()
            _native.atomic_write(str(path), data, retain_existing)
            # After the commit, deliver completion even if cancellation arrives.
            return geojson

        def done(geojson):
            item = {"id": uuid4().hex, "name": options["name"], "bbox": list(request.bbox),
                    "timestamp": datetime.now(timezone.utc).isoformat(), "geojson": geojson}
            self.state.history = [old for old in self.state.history if not (old["name"] == item["name"] and old["bbox"] == item["bbox"])]
            self.state.history.insert(0, item)
            self.state.last_directory = str(Path(path).parent)
            self.rebuild_history()
            self.message.emit(self.text("export_completed", path=path))
        self.jobs.submit("export", convert, done)

    def rebuild_history(self):
        features = []
        for item in self.state.history:
            for feature in item["geojson"]["features"]:
                features.append({**feature, "id": f'{item["id"]}:{feature["id"]}'})
        layer = self.state.layer(HISTORY_ID)
        if not layer:
            layer = Layer("過去の出力履歴", id=HISTORY_ID, kind="history", visible=False)
            self.state.layers.append(layer)

        def done(_):
            layer.revision += 1
            self.touch()
        self.jobs.submit("history", lambda token: self.engine.register(HISTORY_ID, json.dumps(features, ensure_ascii=False), token), done)
