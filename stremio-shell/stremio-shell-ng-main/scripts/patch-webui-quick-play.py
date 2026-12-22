#!/usr/bin/env python3
"""Bind Watch Now to Torrentio Quick Play and expose one resolution setting.

The minimal patch touches only the bundled Settings option and existing Watch
Now handler; the rest of the Stremio Web UI stays upstream. Supports upgrading
an already patched bundle without duplicating injected elements.
"""
from __future__ import annotations

import sys
from pathlib import Path

MARKER = "__mystremioQuickPlay"
SETTING = "Autoplay Torrentio resolution"
STATE_OLD = (
    'qpRs=(0,s.useState)(function(){return window.StremioCustomQuickPlay?window.StremioCustomQuickPlay.readIds("resolution"):["1080p"]}),qpRes=qpRs[0],qpSetRes=qpRs[1],'
    'qpQs=(0,s.useState)(function(){return window.StremioCustomQuickPlay?window.StremioCustomQuickPlay.readIds("quality"):[]}),qpQual=qpQs[0],qpSetQual=qpQs[1],'
)
STATE_NEW = (
    'qpRs=(0,s.useState)(function(){return window.StremioCustomQuickPlay?window.StremioCustomQuickPlay.getAutoResolution():"1080p"}),qpRes=qpRs[0],qpSetRes=qpRs[1],'
)
ROWS_OLD = (
    's.default.createElement(A.Option,{label:"Quick Play resolution"},s.default.createElement(O.default,{items:(window.StremioCustomQuickPlay?window.StremioCustomQuickPlay.RESOLUTIONS:[]).map(function(e){return{id:e.id,label:e.label,checked:qpRes.indexOf(e.id)>=0}}),emptyLabel:"Any",onToggle:function(e,t){qpSetRes(function(a){var n=t?a.indexOf(e)<0?a.concat([e]):a:a.filter(function(i){return i!==e});window.StremioCustomQuickPlay&&window.StremioCustomQuickPlay.writeIds("resolution",n);return n})}})),'
    's.default.createElement(A.Option,{label:"Quick Play quality"},s.default.createElement(O.default,{items:(window.StremioCustomQuickPlay?window.StremioCustomQuickPlay.QUALITIES:[]).map(function(e){return{id:e.id,label:e.label,checked:qpQual.indexOf(e.id)>=0}}),emptyLabel:"Any",onToggle:function(e,t){qpSetQual(function(a){var n=t?a.indexOf(e)<0?a.concat([e]):a:a.filter(function(i){return i!==e});window.StremioCustomQuickPlay&&window.StremioCustomQuickPlay.writeIds("quality",n);return n})}})),'
)
ROWS_NEW = (
    's.default.createElement(A.Option,{label:"Autoplay Torrentio resolution"},s.default.createElement(O.default,{items:(window.StremioCustomQuickPlay?window.StremioCustomQuickPlay.AUTO_RESOLUTIONS:[]).map(function(e){return{id:e.id,label:e.label,checked:qpRes===e.id}}),emptyLabel:"1080p",onToggle:function(e,t){if(!t)return;qpSetRes(e);window.StremioCustomQuickPlay&&window.StremioCustomQuickPlay.setAutoResolution(e)}})),'
)
OLD_MISS = 'setTimeout(function(){cancelled()||msSetWatch(null)},(result&&result.hold)||4e3);return}'
NEW_MISS = 'setTimeout(function(){if(cancelled())return;msSetWatch(null);window.location.hash=window.StremioCustomQuickPlay.detailsHash(title)},(result&&result.hold)||350);return}'


def replace_once(source: str, label: str, old: str, new: str) -> str:
    count = source.count(old)
    if count != 1:
        raise RuntimeError(f"{label} needle count={count} (expected 1)")
    return source.replace(old, new, 1)


def patch_main(path: Path) -> bool:
    text = path.read_text(encoding="utf-8")
    if MARKER in text:
        if SETTING in text:
            print(f"Verified current Quick Play in {path}")
            return False
        # In-place migration of the earlier bundled patch, preserving all
        # unrelated upstream changes and local bundle patches.
        text = replace_once(text, "old Quick Play state", STATE_OLD, STATE_NEW)
        text = replace_once(text, "old Quick Play settings", ROWS_OLD, ROWS_NEW)
        text = replace_once(text, "old fallback", OLD_MISS, NEW_MISS)
    else:
        text = replace_once(
            text, "resolve call",
            "msHeroResolvePlayer(title,cancelled,function(info)",
            "(window.StremioCustomQuickPlay&&window.StremioCustomQuickPlay.resolve||msHeroResolvePlayer)(title,cancelled,function(info)/*"
            + MARKER + "*/",
        )
        text = replace_once(
            text, "result handler",
            'msSetInfo(result?{label:result.reasons.length?"No stream with the selected settings, playing the closest":result.addon?"Playing via "+result.addon:"Starting playback",file:result.file,criteria:result.criteria,reasons:result.reasons.length?result.reasons:["Matches all your preferences"]}:{label:"No playable stream found, opening details"});setTimeout(function(){if(msStop.current)return;if(!result){if(cancelled())return;msSetWatch(null);return h(title)}',
            'if(!result||result.miss||!result.hash){msSetInfo({label:(result&&result.label)||"No suitable Torrentio stream",criteria:result&&result.criteria,reasons:(result&&result.reasons)||[]});'
            + NEW_MISS
            + 'msSetInfo({label:result.label||(result.addon?"Playing via "+result.addon:"Starting playback"),file:result.file,criteria:result.criteria,reasons:result.reasons&&result.reasons.length?result.reasons:["Matches all your preferences"]});setTimeout(function(){if(msStop.current||cancelled())return;',
        )
        text = replace_once(
            text, "hold",
            "window.location.hash=result.hash},result?result.hold:1500)",
            "window.location.hash=result.hash},result.hold||350)",
        )
        text = replace_once(
            text, "Quick Play state",
            "h=(0,s.useState)({intro:!1,credits:!1,recap:!1}),f=h[0],B=h[1],",
            "h=(0,s.useState)({intro:!1,credits:!1,recap:!1}),f=h[0],B=h[1]," + STATE_NEW,
        )
        text = replace_once(
            text, "Autoplay settings row",
            's.default.createElement(A.Option,{label:"Autoskip"}',
            ROWS_NEW + 's.default.createElement(A.Option,{label:"Autoskip"}',
        )
    path.write_text(text, encoding="utf-8")
    print(f"Patched Torrentio autoplay into {path}")
    return True


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: patch-webui-quick-play.py <main.js>", file=sys.stderr)
        return 2
    path = Path(sys.argv[1])
    if not path.is_file():
        print(f"Missing main.js: {path}", file=sys.stderr)
        return 1
    try:
        patch_main(path)
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
