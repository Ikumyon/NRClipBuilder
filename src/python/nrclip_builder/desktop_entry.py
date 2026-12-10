"""Register a user launcher for the unpacked Linux distribution."""

import os
from pathlib import Path
from tempfile import NamedTemporaryFile


DESKTOP_ID = "io.github.ikumyon.NRClipBuilder"


def escape_value(value: str) -> str:
    return value.replace("\\", "\\\\").replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")


def escape_exec(executable: Path) -> str:
    argument = str(executable).replace("%", "%%")
    quoted = "".join("\\" + char if char in '\\"`$' else char for char in argument)
    return escape_value(f'"{quoted}"')


def register_desktop_entry(executable: Path, icon: Path) -> None:
    if not icon.is_file():
        raise FileNotFoundError(icon)

    data_home = Path(os.environ.get("XDG_DATA_HOME", ""))
    if not data_home.is_absolute():
        data_home = Path.home() / ".local/share"
    desktop = data_home / "applications" / f"{DESKTOP_ID}.desktop"
    content = (
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=NRClipBuilder\n"
        f"Exec={escape_exec(executable)}\n"
        f"Icon={escape_value(str(icon))}\n"
        "Terminal=false\n"
        "Categories=Graphics;\n"
    ).encode("utf-8")

    try:
        if desktop.read_bytes() == content:
            return
    except FileNotFoundError:
        pass

    desktop.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with NamedTemporaryFile(dir=desktop.parent, prefix=f".{DESKTOP_ID}-", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(content)
        temporary.replace(desktop)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
