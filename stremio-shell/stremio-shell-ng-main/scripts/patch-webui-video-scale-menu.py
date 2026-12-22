#!/usr/bin/env python3
"""Move Stremio's Fit/Crop/Stretch cycle from the control-bar icon to its ... menu.

Patch the checked-in webpack bundle; keep this manifest step so rebuilding the
upstream Web UI produces the same player layout. Labels use Stremio's existing
localizations and the handler retains its original Fit -> Crop -> Stretch cycle.
"""
from pathlib import Path
import sys

MARKER = "/*__mystremioVideoScaleMenu*/"


def replace(text: str, old: str, new: str, count: int = 1) -> str:
    actual = text.count(old)
    if actual != count:
        raise RuntimeError(f"expected {count} occurrences of {old[:90]!r}, found {actual}")
    return text.replace(old, new, count)


def patch(path: Path) -> None:
    source = path.read_text(encoding="utf-8")
    if MARKER in source:
        if (
            source.count(MARKER) != 1
            or source.count('icon:"tv-outline",label:O("VIDEO_SCALE")') != 1
            or source.count("selectedExtraSubtitlesTrackId:kt,videoScale:Ue.state.videoScale") != 2
            or 'name:"scale"' in source[source.find("onToggleSubtitlesMenu"):source.find("onToggleSubtitlesMenu")+8000]
        ):
            raise RuntimeError("video-scale patch marker exists but menu implementation is inconsistent")
        print(f"Verified existing video-scale menu in {path}")
        return

    # The player still owns the state and cycle handler. Remove just the
    # control-bar button, not the original state-change code.
    source = replace(
        source,
        'r.createElement(s,{className:T(u["control-bar-button"],{disabled:null===w}),title:z,tabIndex:-1,onClick:j},r.createElement(S,{className:u.icon,name:"scale"})),',
        '',
    )
    source = replace(source, ',"videoScale","videoScaleLabel","onVideoScaleChanged"', '')
    source = replace(source, 'w=e.videoScale,z=e.videoScaleLabel,j=e.onVideoScaleChanged,', '')
    source = replace(source, 'videoScale:_.string,videoScaleLabel:_.string,onVideoScaleChanged:_.func,', '')
    source = replace(
        source,
        'videoScale:Ue.state.videoScale,videoScaleLabel:Qt[Ue.state.videoScale||"contain"],onVideoScaleChanged:sa,onToggleStatisticsMenu:Dt',
        'onToggleStatisticsMenu:Dt',
    )

    # The options menu (horizontal ...) already has keyboard-accessible
    # rows; reuse one instead of introducing another button or menu.
    source = replace(
        source,
        'u=e.selectedExtraSubtitlesTrackId,O=_().t',
        'u=e.selectedExtraSubtitlesTrackId,w=e.videoScale,z=e.videoScaleLabel,j=e.onVideoScaleChanged,O=_().t',
    )
    source = replace(
        source,
        'onMouseDown:g},m||L?E.createElement(I,{icon:"link"',
        'onMouseDown:g},E.createElement(I,{icon:"tv-outline",label:O("VIDEO_SCALE")+" "+(z||O("PLAYER_SCALE_FIT")),disabled:null===w,onClick:j'
        + MARKER + '}),m||L?E.createElement(I,{icon:"link"',
    )
    source = replace(
        source,
        'u.propTypes={className:n.string,stream:n.object,playbackDevices:n.array,extraSubtitlesTracks:n.array,selectedExtraSubtitlesTrackId:n.string}',
        'u.propTypes={className:n.string,stream:n.object,playbackDevices:n.array,extraSubtitlesTracks:n.array,selectedExtraSubtitlesTrackId:n.string,videoScale:n.string,videoScaleLabel:n.string,onVideoScaleChanged:n.func}',
    )
    source = replace(
        source,
        'selectedExtraSubtitlesTrackId:kt}',
        'selectedExtraSubtitlesTrackId:kt,videoScale:Ue.state.videoScale,videoScaleLabel:Qt[Ue.state.videoScale||"contain"],onVideoScaleChanged:sa}',
        2,
    )
    path.write_text(source, encoding="utf-8")
    print(f"Moved video scaling into player options menu in {path}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: patch-webui-video-scale-menu.py <main.js>")
    try:
        patch(Path(sys.argv[1]))
    except RuntimeError as exc:
        raise SystemExit(str(exc))
