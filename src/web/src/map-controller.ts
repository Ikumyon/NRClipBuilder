import * as L from "leaflet";
import { formatElevationError } from "./elevation.ts";
import {
  createElevationSampler,
  ElevationSampleError,
} from "./elevation-sampler.ts";
import {
  draftSegments,
  geometryVertices,
  lineStyle,
  structureOf,
} from "./geometry.ts";
import { continuousLineNetwork, lineLength } from "./line-profile.ts";
import type {
  BBox,
  Collection,
  Command,
  ControlsState,
  Draft,
  Geometry,
  LayerPayload,
  MapEvent,
  MapFeature,
  MapPayload,
  Position,
  Properties,
  Strings,
  Structure,
} from "./types.ts";

export function createMapController(
  container: HTMLDivElement,
  sendEvent: (event: MapEvent) => void,
  onControls: (state: ControlsState) => void,
) {
  const map = L.map(container, {
    preferCanvas: true,
    renderer: L.canvas({ tolerance: 6 }),
  }).setView([35.68, 139.76], 6);
  const resize = new ResizeObserver(() => map.invalidateSize());
  resize.observe(container);
  type FeatureEntry = { encoded: string; feature: MapFeature; path: L.Layer };
  type DataEntry = {
    group: L.GeoJSON<Properties>;
    features: Map<string, FeatureEntry>;
    kind: LayerPayload["kind"];
    opacity: number;
    profiles?: StructureProfiles;
  };
  const dataLayers = new Map<string, DataEntry>(),
    tileLayers = new Map<string, { url: string; group: L.TileLayer }>();
  const visibleProfiles: StructureProfiles = {};
  const historyBounds = L.layerGroup().addTo(map),
    boundsHandles = L.layerGroup().addTo(map);
  const drawing = L.featureGroup().addTo(map),
    draftVertices = L.layerGroup().addTo(map),
    vertices = L.layerGroup().addTo(map);
  let selected: string | null = null;
  let editTarget: { layerId: string; feature: MapFeature } | null = null;
  let bbox: BBox | null = null,
    bboxRect: L.Rectangle | null = null;
  let selecting = false,
    selectionStart: L.LatLng | null = null,
    selectionPreview: L.Rectangle | null = null;
  let drawMode = false,
    structure: Structure = "ground";
  let points: Position[] = [],
    segments: Draft["segments"] = [];
  let drawCursor: L.LatLng | null = null,
    drawPreview: L.Polyline | null = null;
  let strings: Strings = {},
    hint = "";
  let elevation = "";
  let elevationFailure: {
    error: unknown;
    timedOut: boolean;
    latitude: number;
    longitude: number;
  } | null = null;
  let disposed = false;
  const sampler = createElevationSampler();
  function elevationErrorText() {
    if (!elevationFailure) return "";
    const { error, timedOut, latitude, longitude } = elevationFailure;
    return `${label("map_elevation_error", "Elevation unavailable")} (${latitude.toFixed(7)}, ${longitude.toFixed(7)}): ${formatElevationError(error, timedOut, strings)}`;
  }
  function notify() {
    onControls({
      strings,
      selecting,
      hint,
      elevation,
      elevationError: elevationErrorText(),
    });
  }
  function setHint(value: string) {
    hint = value;
    notify();
  }
  function label(key: string, defaultValue: string): string {
    const value = strings[key];
    return typeof value === "string" ? value : defaultValue;
  }
  function emit<T extends MapEvent["type"]>(
    type: T,
    payload?: Omit<Extract<MapEvent, { type: T }>, "type">,
  ) {
    if (!disposed) sendEvent({ type, ...payload } as MapEvent);
  }
  function pointIcon(className: string) {
    return L.divIcon({ className, iconSize: [10, 10], iconAnchor: [5, 5] });
  }
  function coordinate(latlng: L.LatLng): Position {
    return [latlng.lng, latlng.lat];
  }
  function latlng(p: Position): L.LatLngTuple {
    return [p[1], p[0]];
  }
  function escapeNode(text: string) {
    const node = document.createElement("span");
    node.textContent = String(text);
    return node;
  }
  const distanceBetween = (a: Position, b: Position) =>
    map.distance(latlng(a), latlng(b));

  type LineNetwork = ReturnType<typeof continuousLineNetwork>;
  type ContinuousStructure = Exclude<Structure, "ground">;
  type StructureProfiles = Partial<Record<ContinuousStructure, LineNetwork>>;

  function lineInfo(
    line: Position[],
    bridge?: Promise<(offset: number) => number>,
  ): HTMLElement {
    const node = document.createElement("dl");
    node.className = "line-measurements";
    function addMeasurement(title: string, value: string) {
      const term = document.createElement("dt");
      term.textContent = title;
      const detail = document.createElement("dd");
      detail.textContent = value;
      node.append(term, detail);
      return detail;
    }
    const distance = lineLength(line, distanceBetween);
    const elevation = addMeasurement(label("map_elevation", "Elevation"), "…");
    addMeasurement(
      label("map_distance", "Distance"),
      `${distance.toFixed(1)} m`,
    );
    const slope = addMeasurement(label("map_slope", "Gradient"), "…");
    const elevations = bridge
      ? bridge.then((height) => [height(0), height(distance)])
      : Promise.all([sampler.sample(line[0]), sampler.sample(line.at(-1)!)]);
    void elevations
      .then(([a, b]) => {
        if (disposed) return;
        elevation.textContent = `${a.toFixed(1)} m → ${b.toFixed(1)} m`;
        if (distance > 0) {
          const gradient = (((b - a) / distance) * 1000).toFixed(1);
          slope.textContent = `${Number(gradient) > 0 ? "+" : ""}${gradient} ‰`;
        } else {
          slope.textContent = "—";
        }
      })
      .catch((error: unknown) => {
        if (disposed) return;
        elevation.textContent = "—";
        slope.textContent = "—";
        const message = document.createElement("p");
        message.className = "line-tooltip-note";
        message.textContent = profileErrorText(error);
        node.after(message);
      });
    return node;
  }
  function profileErrorText(error: unknown) {
    return error instanceof Error && error.message === "ambiguous_line"
      ? label("map_line_profile_unavailable", "Line profile unavailable")
      : sampleErrorText(error);
  }

  function positionOnLine(line: Position[], cursor: L.LatLng) {
    const target = map.latLngToLayerPoint(cursor);
    let nearest = { point: line[0], offset: 0, pixels: Infinity };
    let offset = 0;
    for (let index = 1; index < line.length; index++) {
      const start = map.latLngToLayerPoint(latlng(line[index - 1]));
      const vector = map
        .latLngToLayerPoint(latlng(line[index]))
        .subtract(start);
      const delta = target.subtract(start);
      const squared = vector.x ** 2 + vector.y ** 2;
      const fraction = squared
        ? Math.max(
            0,
            Math.min(1, (delta.x * vector.x + delta.y * vector.y) / squared),
          )
        : 0;
      const point = start.add(vector.multiplyBy(fraction));
      const pixels = point.distanceTo(target);
      const length = distanceBetween(line[index - 1], line[index]);
      if (pixels < nearest.pixels) {
        nearest = {
          point: coordinate(map.layerPointToLatLng(point)),
          offset: offset + length * fraction,
          pixels,
        };
      }
      offset += length;
    }
    return nearest;
  }

  function bindLineHover(
    path: L.Layer,
    lines: Position[][],
    properties: Properties,
    structure: Structure,
    profile?: () => LineNetwork,
  ) {
    let profiles: Promise<(offset: number) => number>[] = [];
    let clearance: HTMLElement | undefined;
    let measuredLines: Position[][] = [];
    let highlight: L.Polyline | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    const depth = properties.girder_depth_m;
    const hasDepth =
      typeof depth === "number" && Number.isFinite(depth) && depth >= 0;
    const clearanceLabel = () =>
      hasDepth
        ? label(
            "map_under_bridge_clearance",
            "Under-bridge clearance (estimate)",
          )
        : label("map_track_above_ground", "Track above ground (estimate)");
    function clearPending() {
      if (timer !== undefined) clearTimeout(timer);
      revision++;
    }
    function tooltipContent() {
      const node = document.createElement("div");
      node.className = "line-tooltip-content";
      const metadata = escapeNode(
        Object.entries(properties)
          .filter(
            ([key]) =>
              key !== "_manual_line_id" && key !== "_manual_line_order",
          )
          .map(([key, value]) => `${key}: ${value}`)
          .join("\n"),
      );
      if (metadata.textContent) {
        metadata.className = "line-tooltip-note";
        node.append(metadata);
      }
      const network = profile?.();
      profiles =
        network && structure === "bridge"
          ? lines.map((line) => network(line, sampler.sample))
          : [];
      measuredLines = [];
      if (network) {
        const measuredParts = new Set<Position[]>();
        for (const line of lines) {
          if (measuredParts.has(line)) continue;
          try {
            const span = network.span(line);
            for (const part of span.parts) measuredParts.add(part);
            measuredLines.push(span.coordinates);
            node.append(lineInfo(span.coordinates));
          } catch (error) {
            measuredLines.push(line);
            node.append(lineInfo(line, Promise.reject(error)));
          }
        }
      } else {
        measuredLines = lines;
        for (const line of lines) {
          node.append(lineInfo(line));
        }
      }
      if (profiles.length) {
        for (const pending of profiles) void pending.catch(() => {});
        clearance = escapeNode(`${clearanceLabel()}: …`);
        clearance.className = "line-tooltip-note";
        node.append(clearance);
      }
      return node;
    }
    path.bindTooltip(tooltipContent, {
      className: "line-tooltip",
      direction: "center",
      sticky: true,
      opacity: 1,
    });
    let stopPositioning: (() => void) | undefined;
    path.on("tooltipopen", ({ tooltip }) => {
      const element = tooltip.getElement();
      if (!element) return;
      if (measuredLines.length) {
        highlight = L.polyline(
          measuredLines.map((line) => line.map(latlng)),
          { color: "#ffae00", weight: 7, opacity: 0.95, interactive: false },
        ).addTo(map);
      }
      const margin = 8;
      const gap = 12;
      const position = () => {
        const anchor = tooltip.getLatLng();
        if (!anchor || !tooltip.isOpen()) return;
        const size = map.getSize();
        element.style.maxWidth = `${Math.max(0, size.x - margin * 2)}px`;
        element.style.maxHeight = `${Math.max(0, size.y - margin * 2)}px`;
        const point = map.latLngToContainerPoint(anchor);
        const width = element.offsetWidth;
        const height = element.offsetHeight;
        let left = point.x - width / 2;
        let top = point.y - height / 2;
        if (point.x + gap + width <= size.x - margin) {
          left = point.x + gap;
        } else if (point.x - gap - width >= margin) {
          left = point.x - gap - width;
        } else {
          top =
            point.y + gap + height <= size.y - margin
              ? point.y + gap
              : point.y - gap - height;
        }
        left = Math.max(margin, Math.min(left, size.x - margin - width));
        top = Math.max(margin, Math.min(top, size.y - margin - height));
        tooltip.setLatLng(anchor);
        element.style.translate = `${left - point.x + width / 2}px ${top - point.y + height / 2}px`;
      };
      const observer = new ResizeObserver(position);
      observer.observe(element);
      path.on("mousemove", position);
      map.on("move resize", position);
      stopPositioning = () => {
        observer.disconnect();
        path.off("mousemove", position);
        map.off("move resize", position);
      };
      position();
    });
    path.on("mousemove", (event: L.LeafletMouseEvent) => {
      if (!clearance) return;
      clearPending();
      const current = revision;
      const output = clearance;
      timer = setTimeout(() => {
        const locations = lines.map((line) =>
          positionOnLine(line, event.latlng),
        );
        const index = locations.reduce(
          (best, candidate, i) =>
            candidate.pixels < locations[best].pixels ? i : best,
          0,
        );
        const location = locations[index];
        void Promise.all([profiles[index], sampler.sample(location.point)])
          .then(([height, ground]) => {
            if (current !== revision || disposed) return;
            const value =
              height(location.offset) - ground - (hasDepth ? depth : 0);
            output.textContent = `${clearanceLabel()}: ${value.toFixed(1)} m`;
          })
          .catch((error: unknown) => {
            if (current === revision && !disposed)
              output.textContent = `${clearanceLabel()}: ${profileErrorText(error)}`;
          });
      }, 200);
    });
    path.on("tooltipclose remove", () => {
      highlight?.remove();
      highlight = undefined;
      stopPositioning?.();
      stopPositioning = undefined;
      clearPending();
      clearance = undefined;
    });
  }
  function sampleErrorText(error: unknown) {
    return formatElevationError(
      error instanceof ElevationSampleError ? error.original : error,
      error instanceof ElevationSampleError && error.timedOut,
      strings,
    );
  }

  function editableLines(geometry: Geometry): Position[][] {
    if (geometry.type === "LineString") return [geometry.coordinates];
    if (geometry.type === "MultiLineString") return geometry.coordinates;
    if (geometry.type === "GeometryCollection")
      return geometry.geometries.flatMap(editableLines);
    return [];
  }

  function structureLines(dataset: DataEntry, structure: ContinuousStructure) {
    return [...dataset.features.values()].flatMap(({ feature }) =>
      structureOf(feature.properties) === structure
        ? editableLines(feature.geometry).filter((line) => line.length > 1)
        : [],
    );
  }

  function datasetProfile(dataset: DataEntry, structure: ContinuousStructure) {
    if (dataset.kind === "history")
      return ((dataset.profiles ??= {})[structure] ??= continuousLineNetwork(
        structureLines(dataset, structure),
        distanceBetween,
      ));
    return (visibleProfiles[structure] ??= continuousLineNetwork(
      [...dataLayers.values()]
        .filter((entry) => entry.kind === "data" && map.hasLayer(entry.group))
        .flatMap((entry) => structureLines(entry, structure)),
      distanceBetween,
    ));
  }
  function selectFeature(layerId: string, feature: MapFeature) {
    vertices.clearLayers();
    if (
      drawMode ||
      layerId !== selected ||
      dataLayers.get(layerId)?.kind !== "data"
    )
      return;
    const target = { layerId, feature: structuredClone(feature) };
    editTarget = target;
    for (const line of editableLines(target.feature.geometry)) {
      for (let index = 0; index < line.length; index++) {
        const originalPosition = line[index].slice();
        const marker = L.marker(latlng(line[index]), {
          draggable: true,
          icon: pointIcon("vertex"),
        }).addTo(vertices);
        marker.on("drag", () => {
          const position = nearestPoint(marker.getLatLng(), originalPosition);
          marker.setLatLng(position);
          line[index] = coordinate(position);
          const path = dataLayers.get(layerId)?.features.get(feature.id)?.path;
          if (path instanceof L.Polyline)
            path.setLatLngs(
              editableLines(target.feature.geometry).map((part) =>
                part.map(latlng),
              ),
            );
        });
        marker.on("click", (event) => {
          if (drawMode) addPoint(marker.getLatLng());
          L.DomEvent.stopPropagation(event);
        });
        marker.on("dragend", () => {
          emit("edit", { layer_id: layerId, feature: target.feature });
        });
      }
    }
  }

  function update(payload: MapPayload) {
    selected = payload.selected;
    delete visibleProfiles.bridge;
    delete visibleProfiles.tunnel;
    const alive = new Set(payload.layers.map((layer) => layer.id));
    for (const [id, entry] of dataLayers)
      if (!alive.has(id)) {
        map.removeLayer(entry.group);
        dataLayers.delete(id);
      }
    for (const [id, entry] of tileLayers)
      if (!alive.has(id)) {
        map.removeLayer(entry.group);
        tileLayers.delete(id);
      }
    let order = 300;
    const visibleData: DataEntry[] = [];
    for (const layer of payload.layers) {
      if (layer.kind === "tile") {
        let entry = tileLayers.get(layer.id);
        if (entry && entry.url !== layer.url) {
          map.removeLayer(entry.group);
          tileLayers.delete(layer.id);
          entry = undefined;
        }
        if (!entry) {
          entry = {
            url: layer.url,
            group: L.tileLayer(layer.url, {
              attribution: layer.attribution,
              maxZoom: 20,
            }),
          };
          tileLayers.set(layer.id, entry);
        }
        entry.group.setOpacity(layer.opacity).setZIndex(order++);
        if (layer.visible) entry.group.addTo(map);
        else map.removeLayer(entry.group);
        continue;
      }
      let entry = dataLayers.get(layer.id);
      if (!entry) {
        const features = new Map<string, FeatureEntry>();
        const group = L.geoJSON<Properties>(undefined, {
          pointToLayer: (_, p) => L.circleMarker(p, { radius: 4 }),
          onEachFeature: (feature, path) => {
            const typed = feature as MapFeature;
            features.set(typed.id, {
              encoded: JSON.stringify(typed),
              feature: typed,
              path,
            });
            path.on("click", (event) => {
              if (drawMode) return;
              L.DomEvent.stopPropagation(event);
              selectFeature(layer.id, typed);
            });
            const lines = editableLines(typed.geometry).filter(
              (line) => line.length > 1,
            );
            const structure = structureOf(typed.properties);
            bindLineHover(
              path,
              lines,
              typed.properties,
              structure,
              structure === "ground"
                ? undefined
                : () => datasetProfile(dataLayers.get(layer.id)!, structure),
            );
          },
        });
        entry = { group, features, kind: layer.kind, opacity: -1 };
        dataLayers.set(layer.id, entry);
      }
      if (layer.geojson) {
        entry.profiles = undefined;
        const geojson: Collection =
          typeof layer.geojson === "string"
            ? JSON.parse(layer.geojson)
            : layer.geojson;
        const ids = new Set();
        for (const feature of geojson.features) {
          ids.add(feature.id);
          const encoded = JSON.stringify(feature),
            previous = entry.features.get(feature.id);
          if (previous && previous.encoded === encoded) continue;
          if (previous) entry.group.removeLayer(previous.path);
          entry.group.addData(feature);
        }
        for (const [id, previous] of entry.features)
          if (!ids.has(id)) {
            entry.group.removeLayer(previous.path);
            entry.features.delete(id);
          }
      }
      if (layer.geojson || entry.opacity !== layer.opacity) {
        entry.opacity = layer.opacity;
        entry.group.setStyle((feature) => {
          const style = lineStyle(
            feature?.properties || {},
            layer.kind === "history",
            layer.name.toLowerCase().includes("osm"),
          );
          return {
            ...style,
            opacity: style.opacity * layer.opacity,
            fillOpacity: 0.2 * layer.opacity,
          };
        });
      }
      if (layer.visible) {
        entry.group.addTo(map);
        visibleData.push(entry);
      } else map.removeLayer(entry.group);
    }
    for (const entry of visibleData) entry.group.bringToFront();
    drawing.bringToFront();
    vertices.clearLayers();
    editTarget = null;
    setBBox(payload.bbox);
    historyBounds.clearLayers();
    const historyVisible = payload.layers.some(
      (layer) => layer.kind === "history" && layer.visible,
    );
    if (historyVisible)
      for (const item of payload.history) {
        const [w, s, e, n] = item.bbox;
        const rect = L.rectangle(
          [
            [s, w],
            [n, e],
          ],
          { color: "#f08c00", weight: 1, fillOpacity: 0.03 },
        ).addTo(historyBounds);
        rect.bindTooltip(() => escapeNode(item.name), {
          permanent: true,
          direction: "top",
          className: "history-label",
        });
        rect.on("click", (event) => {
          L.DomEvent.stopPropagation(event);
          emit("history", { id: item.id });
        });
      }
    emit("rendered");
  }

  function setBBox(value: BBox | null) {
    bbox = value;
    if (bboxRect) map.removeLayer(bboxRect);
    bboxRect = null;
    boundsHandles.clearLayers();
    if (!bbox) return;
    const [w, s, e, n] = bbox;
    bboxRect = L.rectangle(
      [
        [s, w],
        [n, e],
      ],
      { color: "#f08c00", weight: 2, fillOpacity: 0.04, interactive: false },
    ).addTo(map);
    const corners: [number, number, number, number][] = [
      [s, w, 0, 1],
      [n, w, 0, 3],
      [s, e, 2, 1],
      [n, e, 2, 3],
    ];
    const handles: { marker: L.Marker; xi: number; yi: number }[] = [];
    for (const [lat, lon, xi, yi] of corners) {
      const marker = L.marker([lat, lon], {
        draggable: true,
        icon: pointIcon("bbox-handle"),
      }).addTo(boundsHandles);
      handles.push({ marker, xi, yi });
      marker.on("drag", () => {
        if (!bbox) return;
        const b = [...bbox];
        b[xi] = marker.getLatLng().lng;
        b[yi] = marker.getLatLng().lat;
        const normalized: BBox = [
          Math.min(b[0], b[2]),
          Math.min(b[1], b[3]),
          Math.max(b[0], b[2]),
          Math.max(b[1], b[3]),
        ];
        bbox = normalized;
        bboxRect?.setBounds([
          [bbox[1], bbox[0]],
          [bbox[3], bbox[2]],
        ]);
        for (const handle of handles)
          if (handle.marker !== marker)
            handle.marker.setLatLng([bbox[handle.yi], bbox[handle.xi]]);
      });
      marker.on("dragend", () => {
        if (bbox && bbox[0] < bbox[2] && bbox[1] < bbox[3]) {
          const value = bbox;
          setBBox(value);
          emit("bbox", { bbox: value });
        }
      });
    }
  }

  function toggleBBox() {
    selecting = !selecting;
    if (selecting && drawMode) {
      drawMode = false;
      emit("draw_end");
    }
    syncMode();
    setHint(
      selecting ? label("map_select_btn_active", "Drag to select BBox") : "",
    );
  }
  map.on("mousedown", (event) => {
    if (selecting) selectionStart = event.latlng;
  });
  map.on("mousemove", (event) => {
    if (!selecting || !selectionStart) return;
    if (selectionPreview) map.removeLayer(selectionPreview);
    selectionPreview = L.rectangle(
      L.latLngBounds(selectionStart, event.latlng),
      { interactive: false },
    ).addTo(map);
  });
  map.on("mouseup", (event) => {
    if (!selecting || !selectionStart) return;
    const bounds = L.latLngBounds(selectionStart, event.latlng);
    if (selectionPreview) map.removeLayer(selectionPreview);
    selectionPreview = null;
    selectionStart = null;
    selecting = false;
    syncMode();
    setHint("");
    const b: BBox = [
      bounds.getWest(),
      bounds.getSouth(),
      bounds.getEast(),
      bounds.getNorth(),
    ];
    if (b[0] < b[2] && b[1] < b[3]) {
      setBBox(b);
      emit("bbox", { bbox: b });
    }
  });

  function nearestPoint(p: L.LatLng, excluded?: Position) {
    let result = p,
      best = 12;
    const origin = map.latLngToContainerPoint(p);
    for (const entry of dataLayers.values()) {
      if (!map.hasLayer(entry.group)) continue;
      for (const item of entry.features.values())
        for (const c of geometryVertices(item.feature.geometry)) {
          if (excluded && c[0] === excluded[0] && c[1] === excluded[1])
            continue;
          const q = L.latLng(c[1], c[0]),
            distance = origin.distanceTo(map.latLngToContainerPoint(q));
          if (distance < best) {
            best = distance;
            result = q;
          }
        }
    }
    return result;
  }
  function renderDraftLines() {
    drawing.clearLayers();
    const networks: StructureProfiles = {};
    for (const segment of segments) {
      const structure = segment.structure;
      const path = L.polyline(
        segment.coordinates.map(latlng),
        lineStyle({ [segment.structure]: "yes" }),
      ).addTo(drawing);
      bindLineHover(
        path,
        [segment.coordinates],
        {},
        structure,
        structure === "ground"
          ? undefined
          : () =>
              (networks[structure] ??= continuousLineNetwork(
                segments
                  .filter((item) => item.structure === structure)
                  .map((item) => item.coordinates),
                distanceBetween,
              )),
      );
    }
  }

  function renderDraft() {
    renderDraftLines();
    draftVertices.clearLayers();
    points.forEach((p, index) => {
      const marker = L.marker(latlng(p), {
        draggable: drawMode,
        icon: pointIcon("vertex draft-vertex"),
      }).addTo(draftVertices);
      marker.on("drag", () => {
        marker.setLatLng(nearestPoint(marker.getLatLng()));
        points[index] = coordinate(marker.getLatLng());
        rebuildSegments();
        renderDraftLines();
        renderDrawPreview();
      });
      marker.on("dragend", () => {
        draftChanged();
        void sampler.sample(points[index]).catch(() => {});
        if (drawCursor) scheduleElevation(drawCursor, 0);
      });
      marker.on("contextmenu", (event) => {
        L.DomEvent.stopPropagation(event);
        L.DomEvent.preventDefault(event.originalEvent);
        if (!drawMode) return;
        points.splice(index, 1);
        segments.splice(index === 0 ? 0 : index - 1, 1);
        draftChanged();
        if (drawCursor) scheduleElevation(drawCursor, 0);
      });
      marker.on("click", (event) => {
        L.DomEvent.stopPropagation(event);
        if (drawMode) addPoint(marker.getLatLng());
      });
    });
    renderDrawPreview();
  }
  function renderDrawPreview() {
    if (!drawMode || selecting || !points.length || !drawCursor) {
      if (drawPreview) map.removeLayer(drawPreview);
      drawPreview = null;
      return;
    }
    const coordinates = [latlng(points.at(-1)!), nearestPoint(drawCursor)];
    const options: L.PolylineOptions = {
      ...lineStyle({ [structure]: "yes" }),
      interactive: false,
    };
    if (drawPreview) drawPreview.setLatLngs(coordinates).setStyle(options);
    else drawPreview = L.polyline(coordinates, options).addTo(map);
  }
  function draftChanged() {
    rebuildSegments();
    renderDraft();
    emit("draft", { draft: { points, segments } });
  }
  function rebuildSegments() {
    segments = draftSegments(
      points,
      segments.map((segment) => segment.structure),
    );
  }
  function syncMode() {
    if (drawMode) {
      selecting = false;
      selectionStart = null;
      if (selectionPreview) map.removeLayer(selectionPreview);
      selectionPreview = null;
    }
    if (drawMode || selecting) map.doubleClickZoom.disable();
    else map.doubleClickZoom.enable();
    if (selecting) map.dragging.disable();
    else map.dragging.enable();
    map.getContainer().style.cursor = drawMode ? "crosshair" : "";
    renderDraft();
  }
  function addPoint(cursor: L.LatLng) {
    if (!drawMode || selecting) return;
    drawCursor = cursor;
    const p = coordinate(nearestPoint(cursor));
    if (points.length && map.distance(latlng(points.at(-1)!), latlng(p)) < 0.05)
      return;
    if (points.length)
      segments.push({ structure, coordinates: [points.at(-1)!, p] });
    points.push(p);
    void sampler.sample(p).catch(() => {});
    draftChanged();
    scheduleElevation(cursor, 0);
  }
  map.on("click", (event) => {
    addPoint(event.latlng);
  });
  map.on("dblclick", () => {
    if (drawMode && segments.length) emit("finish_draft");
  });
  map.on("contextmenu", (event) => {
    if (drawMode) {
      drawCursor = event.latlng;
      L.DomEvent.preventDefault(event.originalEvent);
      if (!points.length) {
        drawMode = false;
        syncMode();
        notify();
        emit("draw_end");
        return;
      }
      points.pop();
      segments.pop();
      draftChanged();
      scheduleElevation(event.latlng, 0);
    }
  });
  function updateDrawCursor(event: MouseEvent) {
    if (!drawMode) return;
    drawCursor = map.mouseEventToLatLng(event);
    renderDrawPreview();
  }
  function clearDrawCursor() {
    drawCursor = null;
    renderDrawPreview();
  }
  container.addEventListener("mousemove", updateDrawCursor, true);
  container.addEventListener("mouseleave", clearDrawCursor);
  let viewTimer: ReturnType<typeof setTimeout> | undefined;
  map.on("moveend", () => {
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() => {
      const center = map.getCenter();
      emit("view", {
        view: { lat: center.lat, lng: center.lng, zoom: map.getZoom() },
      });
    }, 200);
  });
  let elevationTimer: ReturnType<typeof setTimeout> | undefined;
  let elevationSequence = 0;
  function scheduleElevation(cursor: L.LatLng, delay = 600) {
    clearTimeout(elevationTimer);
    const sequence = ++elevationSequence;
    const p = drawMode ? nearestPoint(cursor) : cursor;
    const last = drawMode ? points.at(-1) : undefined;
    let previous = last;
    let distance = last ? distanceBetween(last, coordinate(p)) : 0;
    if (last && structure !== "ground") {
      for (let index = segments.length - 1; index >= 0; index--) {
        const segment = segments[index];
        if (segment.structure !== structure) break;
        previous = segment.coordinates[0];
        distance += lineLength(segment.coordinates, distanceBetween);
      }
    }
    function measurementText(height: string, gradient: string) {
      let text = label("map_elevation", "Elevation") + ": " + height;
      if (previous)
        text +=
          " · " +
          label("map_distance", "Distance") +
          ": " +
          distance.toFixed(1) +
          " m · " +
          label("map_slope", "Gradient") +
          ": " +
          gradient;
      return text;
    }
    elevation = measurementText("…", distance > 0 ? "…" : "—");
    notify();
    elevationTimer = setTimeout(async () => {
      try {
        const heightRequest = sampler.sample(coordinate(p));
        const startRequest = previous
          ? sampler.sample(previous)
          : heightRequest;
        const [height, startHeight] = await Promise.all([
          heightRequest,
          startRequest,
        ]);
        if (disposed || sequence !== elevationSequence) return;
        elevation = measurementText(
          height + " m",
          distance > 0
            ? (((height - startHeight) / distance) * 1000).toFixed(1) + " ‰"
            : "—",
        );
        elevationFailure = null;
        notify();
      } catch (error) {
        if (!disposed && sequence === elevationSequence) {
          elevation = "";
          elevationFailure = {
            error:
              error instanceof ElevationSampleError ? error.original : error,
            timedOut: error instanceof ElevationSampleError && error.timedOut,
            latitude:
              error instanceof ElevationSampleError ? error.point[1] : p.lat,
            longitude:
              error instanceof ElevationSampleError ? error.point[0] : p.lng,
          };
          console.error("GSI elevation request failed", elevationErrorText());
          notify();
        }
      }
    }, delay);
  }
  map.on("mousemove", (event) => scheduleElevation(event.latlng));

  function command(message: Command) {
    if (message.type === "update") update(message.payload);
    if (message.type === "draw") {
      drawMode = message.active;
      if (!drawMode) drawCursor = null;
      syncMode();
      setHint(
        selecting ? label("map_select_btn_active", "Drag to select BBox") : "",
      );
      vertices.clearLayers();
      editTarget = null;
      scheduleElevation(drawCursor ?? map.getCenter(), 0);
    }
    if (message.type === "structure") {
      structure = message.value;
      renderDrawPreview();
      if (drawMode && drawCursor) scheduleElevation(drawCursor, 0);
      if (editTarget) {
        const props = editTarget.feature.properties;
        delete props.bridge;
        delete props.tunnel;
        props.layer = String({ ground: 0, bridge: 1, tunnel: -1 }[structure]);
        if (structure !== "ground") props[structure] = "yes";
        emit("edit", {
          layer_id: editTarget.layerId,
          feature: editTarget.feature,
        });
      }
    }
    if (message.type === "draft") {
      points = message.draft.points || [];
      segments = message.draft.segments || [];
      rebuildSegments();
      renderDraft();
      if (drawCursor) scheduleElevation(drawCursor, 0);
    }
    if (message.type === "fit" && message.bbox) {
      const [w, s, e, n] = message.bbox;
      map.fitBounds([
        [s, w],
        [n, e],
      ]);
    }
    if (message.type === "locale") {
      strings = message.strings;
      document.documentElement.lang = message.language;
      notify();
      renderDraft();
    }
    if (message.type === "view") {
      clearTimeout(viewTimer);
      map.setView([message.view.lat, message.view.lng], message.view.zoom);
    }
  }

  return {
    command,
    toggleBBox,
    containerPoint: (position: Position) => {
      const p = map.latLngToContainerPoint(latlng(position));
      return [p.x, p.y];
    },
    inspect: () => ({
      points: structuredClone(points),
      segments: structuredClone(segments),
      featureCount: [...dataLayers.values()].reduce(
        (sum, entry) => sum + entry.features.size,
        0,
      ),
      view: { ...map.getCenter(), zoom: map.getZoom() },
      bbox: bbox?.slice() ?? null,
      drawMode,
      selecting,
    }),
    destroy() {
      disposed = true;
      container.removeEventListener("mousemove", updateDrawCursor, true);
      container.removeEventListener("mouseleave", clearDrawCursor);
      clearTimeout(viewTimer);
      clearTimeout(elevationTimer);
      sampler.destroy();
      resize.disconnect();
      map.remove();
    },
  };
}
