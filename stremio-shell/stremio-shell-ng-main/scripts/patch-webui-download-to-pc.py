"""Wire native menus to a separately loaded, optional download client."""
from pathlib import Path
import sys

BUTTON_ANCHOR = 'r.createElement(s,{className:u["control-bar-buttons-menu-button"],onClick:ae}'
BUTTON = 'r.createElement(s,{id:"mystremio-download-to-pc",className:T(u["control-bar-button"],{disabled:!B?.deepLinks?.externalPlayer?.download}),title:B?.deepLinks?.externalPlayer?.download?"Download to PC":"Download to PC (not offered by this stream)","aria-label":"Download to PC",disabled:!B?.deepLinks?.externalPlayer?.download,onClick:function(e){e.stopPropagation();var url=B?.deepLinks?.externalPlayer?.download;if(url)$.openExternal(url)}},r.createElement(S,{className:u.icon,name:"download"})),'
MENU_OLD = 'L?E.createElement(I,{icon:"download",label:O("CTX_DOWNLOAD_VIDEO"),disabled:null===o,onClick:f}):null'
MENU_BROWSER = 'E.createElement(I,{icon:"download",label:L?"Download to PC":"Download to PC (unavailable)",disabled:!L,onClick:f})'
MENU_SERVER = 'E.createElement(I,{icon:"download",label:"Download to server",disabled:!L||location.origin!=="http://127.0.0.1:11475",onClick:function(){L&&window.MyStremioDownloads?.save(L,o?.deepLinks?.externalPlayer?.fileName)}})'
def replace_once(text, old, new):
    if new in text:
        return text
    if text.count(old) != 1:
        raise RuntimeError("Context download anchor changed: " + old[:100])
    return text.replace(old, new, 1)

def patch_context_menus(text):
    stream_anchor = '$&&T.createElement(m,{className:P["context-menu-option-container"],title:I("CTX_DOWNLOAD_VIDEO"),onClick:te},T.createElement(l,{className:P["menu-icon"],name:"download"}),T.createElement("div",{className:P["context-menu-option-label"]},I("CTX_COPY_VIDEO_DOWNLOAD_LINK")))'
    def stream_option(label, action):
        return '$&&T.createElement(m,{className:P["context-menu-option-container"],title:"'+label+'",onClick:function(e){e.preventDefault();e.stopPropagation();e.nativeEvent.togglePopupPrevented=!0;b();'+action+'}},T.createElement(l,{className:P["menu-icon"],name:"download"}),T.createElement("div",{className:P["context-menu-option-label"]},"'+label+'"))'
    text = replace_once(text, stream_anchor, stream_anchor+','+stream_option('Download to PC','M.openExternal($)')+','+stream_option('Download to server','window.MyStremioDownloads?.save($,f?.externalPlayer?.fileName)'))
    text = replace_once(text,'[ae,Z]);return T.useEffect(function(){U||b()}','[ae,Z,$,f,M]);return T.useEffect(function(){U||b()}')
    episode_anchor='s.createElement(c,{className:h["context-menu-option-container"],title:w("CTX_WATCH")},s.createElement("div",{className:h["context-menu-option-label"]},w("CTX_WATCH")))'
    def episode_option(label, mode):
        return 's.createElement(c,{className:h["context-menu-option-container"],title:"'+label+'",onClick:function(e){e.preventDefault();e.stopPropagation();e.nativeEvent.togglePopupPrevented=!0;K();window.MyStremioDownloads?.choose(U,"'+mode+'",Y.openExternal,null,null,a)}},s.createElement("div",{className:h["context-menu-option-label"]},"'+label+'"))'
    text = replace_once(text,episode_anchor,episode_anchor+','+episode_option('Download to PC','browser')+','+episode_option('Download to server','server'))
    text = replace_once(text,'[B,M,te]);return s.useEffect(function(){F||K()}','[B,M,te,U,Y,a]);return s.useEffect(function(){F||K()}')
    # Reuse the provider's existing external-link handling without importing
    # a React hook or changing the poster component's hook order.
    text = replace_once(text, 'value:{openExternal:function(e)', 'value:{openExternal:window.__mystremioOpenExternal=function(e)')
    text = replace_once(text, 'D=e.newVideos,C=e.options,p=e.deepLinks,P=e.dataset',
        'D=e.newVideos,C=window.MyStremioDownloads?.options(e.options,e.deepLinks,e.type,e.dataset?.id)??e.options,p=e.deepLinks,P=e.dataset')
    handler = '"function"==typeof h&&h({type:"select-option",value:e.value,dataset:P,reactEvent:e.reactEvent,nativeEvent:e.nativeEvent})'
    text = replace_once(text, 'H=r.useCallback(function(e){'+handler+'},[P,h])',
        'H=r.useCallback(function(e){if(window.MyStremioDownloads?.select(e.value,p,a,P?.id))return;'+handler+'},[P,h,p,a])')
    fullscreen = 'U&&D?r.createElement(I,{className:R["button-container"],title:c(g?"EXIT_FULLSCREEN":"ENTER_FULLSCREEN")'
    nav = 'D&&window.MyStremioDownloads?r.createElement(I,{className:R["button-container"],title:"Downloads","aria-label":"Downloads",onClick:window.MyStremioDownloads.queue},r.createElement(s,{className:R.icon,name:"download"})):null,'
    text = replace_once(text, fullscreen, nav + fullscreen)
    text = replace_once(text,'{active:G}),onClick:F}),r.createElement("div",{className:T(R["poster-container"]','{active:G}),onClick:F,onContextMenu:function(e){if(e.target.closest("[class*=menu-label-container]"))return;var menu=e.currentTarget.querySelector("[class*=menu-label-container]");if(menu){e.preventDefault();e.stopPropagation();if(!G)menu.click()}else if(typeof g.onContextMenu==="function")g.onContextMenu(e)}}),r.createElement("div",{className:T(R["poster-container"]')
    return text


def patch(path):
    root = path.parents[2]
    assets = Path(__file__).resolve().parent.parent / 'assets'
    index = root / 'index.html'
    html = index.read_text(encoding='utf-8')
    anchor = '<script src="mystremio-preboot.js"></script>'
    tags = '<script src="downloads.js"></script>'
    html = replace_once(html, anchor, anchor + tags)

    text = path.read_text(encoding='utf-8')
    text = replace_once(text, BUTTON_ANCHOR, BUTTON + BUTTON_ANCHOR)
    text = replace_once(text, MENU_OLD, MENU_BROWSER)
    text = replace_once(text, MENU_BROWSER, MENU_BROWSER + ',' + MENU_SERVER)
    text = patch_context_menus(text)
    (root / 'downloads.js').write_bytes((assets / 'custom_server_download.js').read_bytes())
    (root / 'downloads.css').write_bytes((assets / 'downloads.css').read_bytes())
    index.write_text(html, encoding='utf-8')
    path.write_text(text, encoding='utf-8')

if __name__ == "__main__":
    patch(Path(sys.argv[1]))
