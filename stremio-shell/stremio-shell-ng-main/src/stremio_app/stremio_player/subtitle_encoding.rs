//! Repairs UTF-8 text that a subtitle source has already decoded as Windows-1252.
//! For broken embedded MKV text, mpv's sub-codepage cannot fix this: it assumes
//! MKV subtitles are already UTF-8. Only substitute individual damaged cues.

use libmpv2::Mpv;
use libmpv2_sys::{mpv_node, mpv_node__bindgen_ty_1, mpv_node_list};
use std::{ffi::CString, ptr};

const OVERLAY_ID: i64 = 22;

/// The screen overlay is used only for damaged cues. Clean subtitle cues still
/// use MPV's normal libass renderer, retaining their authored appearance.
#[derive(Default)]
pub struct SubtitleEncodingFixer {
    active: bool,
}

impl SubtitleEncodingFixer {
    pub fn update(&mut self, mpv: &Mpv, cue: &str) {
        let repaired = repair_mojibake(cue);
        if let Some(ref text) = repaired {
            // Do not resurrect subtitles the user has intentionally hidden.
            if !self.active && !mpv.get_property::<bool>("sub-visibility").unwrap_or(true) {
                return;
            }
            // Draw the corrected cue first; if drawing fails, retain native text.
            if let Err(code) = update_osd_overlay(mpv, Some(&render_ass(mpv, text))) {
                eprintln!("subtitle encoding overlay failed ({code})");
                self.clear(mpv);
                return;
            }
            if !self.active {
                if mpv.set_property("sub-visibility", false).is_err() {
                    let _ = update_osd_overlay(mpv, None);
                    return;
                }
                self.active = true;
            }
        } else {
            self.clear(mpv);
        }
    }

    pub fn clear(&mut self, mpv: &Mpv) {
        if self.active {
            // Restore native subtitles as soon as the next valid cue arrives,
            // or when playback ends/changes tracks.
            let _ = update_osd_overlay(mpv, None);
            let _ = mpv.set_property("sub-visibility", true);
            self.active = false;
        }
    }
}

fn cp1252_byte(ch: char) -> Option<u8> {
    let code = ch as u32;
    if code <= 0xff {
        return Some(code as u8);
    }
    let byte = match ch {
        '€' => 0x80,
        '‚' => 0x82,
        'ƒ' => 0x83,
        '„' => 0x84,
        '…' => 0x85,
        '†' => 0x86,
        '‡' => 0x87,
        'ˆ' => 0x88,
        '‰' => 0x89,
        'Š' => 0x8a,
        '‹' => 0x8b,
        'Œ' => 0x8c,
        'Ž' => 0x8e,
        '‘' => 0x91,
        '’' => 0x92,
        '“' => 0x93,
        '”' => 0x94,
        '•' => 0x95,
        '–' => 0x96,
        '—' => 0x97,
        '˜' => 0x98,
        '™' => 0x99,
        'š' => 0x9a,
        '›' => 0x9b,
        'œ' => 0x9c,
        'ž' => 0x9e,
        'Ÿ' => 0x9f,
        _ => return None,
    };
    Some(byte)
}

/// Repair complete UTF-8 sequences that were interpreted as CP1252/Latin-1.
/// Never reinterpret an entire line: ASCII and genuinely authored Unicode stay
/// intact, and partial/invalid sequences are left untouched.
pub fn repair_mojibake(text: &str) -> Option<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let mut changed = false;
    while i < chars.len() {
        let lead = cp1252_byte(chars[i]).unwrap_or(0);
        let count = match lead {
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => 0,
        };
        if count > 0 && i + count <= chars.len() {
            let mut bytes = Vec::with_capacity(count);
            bytes.push(lead);
            let mut complete = true;
            for ch in &chars[i + 1..i + count] {
                match cp1252_byte(*ch) {
                    Some(b @ 0x80..=0xbf) => bytes.push(b),
                    _ => {
                        complete = false;
                        break;
                    }
                }
            }
            if complete {
                if let Ok(decoded) = std::str::from_utf8(&bytes) {
                    if !decoded.chars().any(char::is_control) {
                        out.push_str(decoded);
                        i += count;
                        changed = true;
                        continue;
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    changed.then_some(out)
}

fn escape_ass(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str(r"\\"),
            '{' => out.push_str(r"\{"),
            '}' => out.push_str(r"\}"),
            '\n' => out.push_str(r"\N"),
            '\r' => {}
            _ => out.push(ch),
        }
    }
    out
}

fn render_ass(mpv: &Mpv, text: &str) -> String {
    let size = mpv.get_property::<f64>("sub-font-size").unwrap_or(55.0);
    let scale = mpv.get_property::<f64>("sub-scale").unwrap_or(1.0);
    let font_size = (size * scale).clamp(16.0, 110.0).round() as u32;
    let position = mpv
        .get_property::<f64>("sub-pos")
        .unwrap_or(100.0)
        .clamp(0.0, 100.0);
    let bottom = (698.0 - (100.0 - position) * 5.5).round() as i32;
    let font = mpv
        .get_property::<String>("sub-font")
        .unwrap_or_else(|_| "sans-serif".into());
    let font = font
        .replace(['{', '}', '\\'], "")
        .chars()
        .take(80)
        .collect::<String>();
    format!(
        "{{\\an2\\pos(640,{bottom})\\fn{font}\\fs{font_size}\\bord2\\shad0\\1c&HFFFFFF&\\3c&H000000&}}{}",
        escape_ass(text)
    )
}

/// Named osd-overlay arguments require mpv_command_node (not mpv_command_string).
/// The C strings and node arrays remain alive throughout the synchronous call.
fn update_osd_overlay(mpv: &Mpv, data: Option<&str>) -> Result<(), i32> {
    let parameters: Vec<(&str, OverlayValue)> = match data {
        Some(text) => vec![
            ("name", OverlayValue::Text("osd-overlay".into())),
            ("id", OverlayValue::Number(OVERLAY_ID)),
            ("format", OverlayValue::Text("ass-events".into())),
            ("data", OverlayValue::Text(text.replace('\0', " "))),
            ("res_x", OverlayValue::Number(1280)),
            ("res_y", OverlayValue::Number(720)),
        ],
        None => vec![
            ("name", OverlayValue::Text("osd-overlay".into())),
            ("id", OverlayValue::Number(OVERLAY_ID)),
            ("format", OverlayValue::Text("none".into())),
            ("data", OverlayValue::Text(String::new())),
        ],
    };
    let keys: Vec<CString> = parameters
        .iter()
        .map(|(k, _)| CString::new(*k).unwrap())
        .collect();
    let values_as_cstr: Vec<CString> = parameters
        .iter()
        .filter_map(|(_, v)| match v {
            OverlayValue::Text(s) => Some(CString::new(s.as_str()).unwrap()),
            _ => None,
        })
        .collect();
    let mut next_text = values_as_cstr.iter();
    let mut values: Vec<mpv_node> = parameters
        .iter()
        .map(|(_, value)| match value {
            OverlayValue::Number(n) => mpv_node {
                format: libmpv2_sys::mpv_format_MPV_FORMAT_INT64,
                u: mpv_node__bindgen_ty_1 { int64: *n },
            },
            OverlayValue::Text(_) => mpv_node {
                format: libmpv2_sys::mpv_format_MPV_FORMAT_STRING,
                u: mpv_node__bindgen_ty_1 {
                    string: next_text.next().unwrap().as_ptr() as *mut _,
                },
            },
        })
        .collect();
    let mut keys_ptrs: Vec<*mut i8> = keys.iter().map(|k| k.as_ptr() as *mut i8).collect();
    let mut args_map = mpv_node_list {
        num: values.len() as i32,
        values: values.as_mut_ptr(),
        keys: keys_ptrs.as_mut_ptr(),
    };
    let mut root = mpv_node {
        format: libmpv2_sys::mpv_format_MPV_FORMAT_NODE_MAP,
        u: mpv_node__bindgen_ty_1 {
            list: &mut args_map,
        },
    };
    let result =
        unsafe { libmpv2_sys::mpv_command_node(mpv.ctx.as_ptr(), &mut root, ptr::null_mut()) };
    if result < 0 {
        Err(result)
    } else {
        Ok(())
    }
}

enum OverlayValue {
    Number(i64),
    Text(String),
}

#[cfg(test)]
mod tests {
    use super::{repair_mojibake, update_osd_overlay};
    use libmpv2::Mpv;
    #[test]
    fn repairs_reported_embedded_subtitle() {
        assert_eq!(
            repair_mojibake("that is mightier than RhÃ»n's."),
            Some("that is mightier than Rhûn's.".into())
        );
    }
    #[test]
    fn repairs_smart_punctuation_but_keeps_good_text() {
        assert_eq!(
            repair_mojibake("Itâ€™s a test â€” déjà vu"),
            Some("It’s a test — déjà vu".into())
        );
        assert_eq!(repair_mojibake("Ângela – Rhûn"), None);
    }

    #[test]
    fn mpv_accepts_corrected_ass_overlay() {
        let player = Mpv::with_initializer(|init| {
            init.set_property("vo", "null")?;
            Ok(())
        })
        .unwrap();
        assert_eq!(update_osd_overlay(&player, Some(r"{\an2}Rhûn's")), Ok(()));
        assert_eq!(update_osd_overlay(&player, None), Ok(()));
    }
}
