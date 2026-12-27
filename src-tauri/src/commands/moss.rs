use super::tagger::gbc::image_oriented_size;
use serde_json::Value;
use std::path::Path;

pub(crate) fn kind(doc: &Value) -> Option<&'static str> {
    if doc.get("bbox_coord_space").is_some()
        || doc.get("bbox_format").is_some()
        || (doc.get("summary").is_some() && doc.get("items").is_some())
    {
        Some("moss_layout")
    } else if doc.get("caption").is_some_and(|v| {
        v.is_object()
            && ["long", "medium", "short"]
                .iter()
                .any(|key| v.get(*key).is_some())
    }) {
        Some("moss_caption")
    } else {
        None
    }
}

// 取最接近原图的等比 16 倍数画布。仅换算坐标，不放大图片。
pub(crate) fn canvas(path: &Path) -> Result<(u32, u32), String> {
    let (w, h) = image_oriented_size(path)?;
    let (mut a, mut b) = (w, h);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    if w == 0 || h == 0 {
        return Err("图片尺寸无效".into());
    }
    let units = ((u64::from(a) + 8) / 16).max(1) * 16;
    let dimension = |n| u32::try_from(u64::from(n / a) * units).map_err(|_| "Layout 画布尺寸过大");
    Ok((dimension(w)?, dimension(h)?))
}

fn fields(value: &Value, allowed: &[&str], name: &str) -> Result<(), String> {
    let obj = value
        .as_object()
        .ok_or_else(|| format!("{name} 必须是对象"))?;
    if let Some(key) = obj.keys().find(|k| !allowed.contains(&k.as_str())) {
        return Err(format!("{name} 含不支持的字段 {key}"));
    }
    Ok(())
}

fn has_text(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.trim().is_empty())
}

fn string_lists(v: &Value, keys: &[&str]) -> Result<(), String> {
    for key in keys {
        if let Some(list) = v.get(*key) {
            if !list.as_array().is_some_and(|a| a.iter().all(has_text)) {
                return Err(format!("{key} 必须是文本数组，内容不能为空"));
            }
        }
    }
    Ok(())
}

fn valid_box(value: &Value, width: u32, height: u32) -> bool {
    let Some([a, b, c, d]) = value.as_array().map(Vec::as_slice) else {
        return false;
    };
    let [Some(x1), Some(y1), Some(x2), Some(y2)] = [a, b, c, d].map(Value::as_f64) else {
        return false;
    };
    x1 >= 0. && x1 < x2 && x2 <= f64::from(width) && y1 >= 0. && y1 < y2 && y2 <= f64::from(height)
}

fn validate_caption(doc: &Value) -> Result<(), String> {
    fields(doc, &["caption", "watermark", "borders"], "MOSS Caption")?;
    let keys = ["long", "medium", "short"];
    fields(&doc["caption"], &keys, "caption")?;
    for key in keys {
        if !has_text(&doc["caption"][key]) {
            return Err(format!("caption.{key} 不能为空"));
        }
    }
    let watermarks = doc["watermark"].as_array().ok_or("watermark 必须是数组")?;
    for (i, item) in watermarks.iter().enumerate() {
        fields(item, &["label", "box_2d"], "水印")?;
        if !has_text(&item["label"]) || !valid_box(&item["box_2d"], 1000, 1000) {
            return Err(format!(
                "第 {} 个水印需要说明和 0 到 1000 范围内的有效坐标",
                i + 1
            ));
        }
    }
    let borders = doc["borders"].as_array().ok_or("borders 必须是数组")?;
    if borders.len() == 1 && borders[0] == "none" {
        return Ok(());
    }
    if borders.is_empty()
        || borders.iter().enumerate().any(|(i, e)| {
            !matches!(e.as_str(), Some("left" | "right" | "up" | "down"))
                || borders[..i].contains(e)
        })
    {
        return Err("请选择图片边框方向，无边框时仅保留 none".into());
    }
    Ok(())
}

fn validate_layout(doc: &Value, path: &Path) -> Result<(), String> {
    fields(
        doc,
        &[
            "width",
            "height",
            "bbox_coord_space",
            "bbox_format",
            "summary",
            "items",
        ],
        "MOSS Layout",
    )?;
    if doc["bbox_coord_space"] != "abs" || doc["bbox_format"] != "xyxy" {
        return Err("MOSS Layout 需要 abs / xyxy 坐标".into());
    }
    let dimension = |key: &str| {
        doc[key]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0 && n % 16 == 0)
            .ok_or("Layout 画布宽高必须为 16 的正整数倍")
    };
    let (w, h) = (dimension("width")?, dimension("height")?);
    let (iw, ih) = image_oriented_size(path)?;
    if u64::from(w) * u64::from(ih) != u64::from(h) * u64::from(iw) {
        return Err("Layout 画布比例与原图不一致".into());
    }
    let summary = &doc["summary"];
    fields(
        summary,
        &["caption", "canvas", "meta", "palette"],
        "summary",
    )?;
    if !has_text(&summary["caption"]) {
        return Err("全图描述不能为空".into());
    }
    if let Some(canvas) = summary.get("canvas") {
        if !matches!(canvas.as_str(), Some("single" | "multi_panel" | "collage")) {
            return Err("Layout 画布类型无效".into());
        }
    }
    string_lists(summary, &["meta", "palette"])?;
    let items = doc["items"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or("Layout 至少需要一个区域")?;
    for (i, item) in items.iter().enumerate() {
        fields(
            item,
            &["label", "caption", "bbox", "text", "tags", "palette"],
            "区域",
        )?;
        if !matches!(
            item["label"].as_str(),
            Some("text" | "object" | "character")
        ) || !has_text(&item["caption"])
        {
            return Err(format!("第 {} 个区域需要有效的类别和描述", i + 1));
        }
        if (item["label"] == "text" || item.get("text").is_some()) && !has_text(&item["text"]) {
            return Err(format!("第 {} 个区域的文字不能为空", i + 1));
        }
        if !valid_box(&item["bbox"], w, h) {
            return Err(format!("第 {} 个区域的坐标无效或超出画布", i + 1));
        }
        string_lists(item, &["tags", "palette"])?;
    }
    Ok(())
}

pub(crate) fn validate(doc: &Value, format: &str, path: &Path) -> Result<(), String> {
    match format {
        "moss_caption" => validate_caption(doc),
        "moss_layout" => validate_layout(doc, path),
        _ => Err("不支持的 MOSS 格式".into()),
    }
}

pub(crate) fn parse_reply(reply: &str, format: &str, path: &Path) -> Result<Value, String> {
    let reply = reply.trim();
    let text = reply
        .strip_prefix("```json")
        .or_else(|| reply.strip_prefix("```"))
        .unwrap_or(reply)
        .trim_end_matches("```")
        .trim();
    let doc = serde_json::from_str(text).map_err(|e| format!("MOSS JSON 无效，{e}"))?;
    validate(&doc, format, path)?;
    Ok(doc)
}

// WebView 会把 12.0 序列化为 12，比较编辑前的快照时只忽略数值表示差异。
fn same_document(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(u, v)| same_document(u, v))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|other| same_document(v, other)))
        }
        _ => a == b,
    }
}

#[tauri::command]
pub fn save_moss_document(
    path: String,
    original: Value,
    document: Value,
    sidecar: bool,
) -> Result<(), String> {
    let image = Path::new(&path);
    if !image.is_file() {
        return Err("找不到原图".into());
    }
    let file = image.with_extension(if sidecar { "moss.json" } else { "json" });
    let current: Value = serde_json::from_slice(&std::fs::read(&file).map_err(|e| e.to_string())?)
        .map_err(|e| format!("无法读取 MOSS 文件，{e}"))?;
    if !same_document(&current, &original) {
        return Err("标签文件已被其他操作修改，请重新加载".into());
    }
    let format = kind(&current).ok_or("当前文件不是 MOSS 标注")?;
    validate(&document, format, image)?;
    let content = serde_json::to_vec_pretty(&document).map_err(|e| e.to_string())?;
    super::config_paths::write_file_atomic(&file, &content).map_err(|e| format!("写入失败，{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::tag_manager::{load_json_dataset, save_single_json_file, JsonTagData};
    use crate::commands::test_support::TempDir;
    use serde_json::json;
    use std::fs;

    fn caption() -> Value {
        json!({"caption":{"long":"A blue cup on a desk.","medium":"A blue cup.","short":"Cup."},
            "watermark":[{"label":"A","box_2d":[10,20,50,120]}],"borders":["up","down"]})
    }
    fn layout() -> Value {
        json!({"width":128,"height":96,"bbox_coord_space":"abs","bbox_format":"xyxy",
            "summary":{"caption":"A café.","meta":["poster"],"canvas":"single"},
            "items":[{"label":"text","text":"营业中\nOPEN","caption":"A sign.","bbox":[0,20,128,96]}]})
    }

    #[test]
    fn parses_caption_and_rejects_incomplete_or_mixed_outputs() {
        let path = Path::new("cafe.png");
        let doc = caption();
        assert_eq!(
            parse_reply(&format!("```json\n{doc}\n```"), "moss_caption", path).unwrap(),
            doc
        );
        for (ptr, val) in [
            ("/caption/medium", json!("  ")),
            ("/caption/short", json!(null)),
            ("/watermark/0/label", json!("")),
            ("/watermark/0/box_2d", json!([40, 0, 10, 20])),
            ("/watermark/0/box_2d", json!([10, 20, 50, 1001])),
            ("/borders", json!(["none", "up"])),
            ("/borders", json!([])),
            ("/borders", json!(["top"])),
        ] {
            let mut bad = doc.clone();
            *bad.pointer_mut(ptr).unwrap() = val;
            assert!(validate(&bad, "moss_caption", path).is_err(), "{bad}");
        }
        assert!(parse_reply("partial text", "moss_caption", path).is_err());
        assert!(parse_reply(&layout().to_string(), "moss_caption", path).is_err());
    }

    #[test]
    fn layout_enforces_training_geometry_and_text() {
        let root = TempDir::new("moss_geometry");
        let image = root.join("sign.png");
        image::RgbImage::new(320, 240).save(&image).unwrap();
        assert_eq!(canvas(&image).unwrap(), (320, 240));
        let doc = layout();
        assert_eq!(
            parse_reply(&doc.to_string(), "moss_layout", &image).unwrap(),
            doc
        );
        for (ptr, val) in [
            ("/height", json!(112)),
            ("/width", json!(127)),
            ("/bbox_format", json!("yxyx")),
            ("/summary/meta", json!([""])),
            ("/items", json!([])),
            ("/items/0/text", json!(3)),
            ("/items/0/text", json!("")),
            ("/items/0/label", json!("person")),
            ("/items/0/bbox", json!([0, 20, 129, 96])),
            ("/items/0/bbox", json!([0, 0, 0, 1])),
        ] {
            let mut bad = doc.clone();
            *bad.pointer_mut(ptr).unwrap() = val;
            assert!(validate(&bad, "moss_layout", &image).is_err(), "{bad}");
        }
        image::RgbImage::new(300, 225).save(&image).unwrap();
        assert_eq!(canvas(&image).unwrap(), (320, 240));
    }

    #[test]
    fn editor_handles_primary_and_companion_and_refuses_stale_saves() {
        let root = TempDir::new("moss_edit");
        let image = root.join("cafe.png");
        image::RgbImage::new(128, 96).save(&image).unwrap();
        let path = image.to_string_lossy().into_owned();
        let read = || {
            load_json_dataset(root.to_string_lossy().into_owned(), None)
                .unwrap()
                .images
                .remove(0)
        };
        let primary = image.with_extension("json");
        let other = image.with_extension("moss.json");
        let doc = caption();
        fs::write(&primary, doc.to_string()).unwrap();
        let item = read();
        assert!(item.structured && item.parse_failed && !item.moss_sidecar);
        assert_eq!(item.moss, Some(doc.clone()));
        assert!(save_single_json_file(path.clone(), JsonTagData::default(), true).is_err());
        let mut edit = doc.clone();
        edit["caption"]["short"] = json!("Blue cup.");
        save_moss_document(path.clone(), doc.clone(), edit.clone(), false).unwrap();
        assert!(save_moss_document(path.clone(), doc.clone(), doc, false).is_err());
        assert_eq!(read().moss, Some(edit));
        let ordinary = r#"{"tags":["cup"],"nl":"A cup."}"#;
        fs::write(&primary, ordinary).unwrap();
        let mut document = layout();
        document["items"][0]["bbox"][1] = json!(20.0);
        fs::write(&other, document.to_string()).unwrap();
        let item = read();
        assert!(!item.parse_failed && !item.structured && item.moss_sidecar);
        assert_eq!(item.data.ai_output.tags, ["cup"]);
        assert_eq!(item.moss, Some(document.clone()));
        document["items"][0]["bbox"][0] = json!(12);
        save_moss_document(path.clone(), layout(), document.clone(), true).unwrap();
        assert!(save_moss_document(path.clone(), document.clone(), caption(), true).is_err());
        assert_eq!(fs::read_to_string(&primary).unwrap(), ordinary);
        assert_eq!(read().moss, Some(document.clone()));
        fs::remove_file(primary).unwrap();
        let item = read();
        assert!(item.parse_failed && item.structured && item.moss_sidecar && item.has_json);
        assert_eq!(item.moss, Some(document));
    }
}
