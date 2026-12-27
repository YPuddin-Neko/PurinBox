use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde_json::Value;

use super::{gbc::SharedAnalyzer, hybrid};
use crate::commands::llm_batch::ItemOutcome;
use crate::commands::llm_client::{self, ChatError, ChatMessage, ChatParams, RequestThrottle};
use crate::commands::{
    config_paths, file_name_lossy, moss, path_key_ci, tag_refine::ensure_trigger_prefix,
};

pub(crate) fn protected_json(image: &Path) -> bool {
    std::fs::read(image.with_extension("json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .is_some_and(|doc| moss::kind(&doc).is_some())
}

pub(crate) fn check_batch(files: &[PathBuf], format: &str) -> Result<(), String> {
    if !matches!(format, "moss_caption" | "moss_layout") {
        return Err("未知的 MOSS 格式".into());
    }
    let mut targets = HashSet::new();
    for path in files {
        for ext in ["json", "moss.json"] {
            if !targets.insert(path_key_ci(&path.with_extension(ext))) {
                return Err("存在共用同一标签文件的重名图片，请先区分文件名".into());
            }
        }
    }
    Ok(())
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("无法读取 {}：{e}", file_name_lossy(path))),
    }
}

struct Target {
    path: PathBuf,
    previous: Option<String>,
}

impl Target {
    fn resolve(image: &Path, format: &str) -> Result<Self, String> {
        for ext in ["moss.json", "json"] {
            let path = image.with_extension(ext);
            let previous = read_optional(&path)?;
            let Some(raw) = &previous else { continue };
            if !raw.trim().is_empty() {
                let doc = serde_json::from_str::<Value>(raw).ok();
                let existing = doc.as_ref().and_then(moss::kind);
                if existing.is_none() && ext == "json" {
                    // 保留参考标签。已有分类 JSON 时，给 MOSS 结果使用独立后缀。
                    return Ok(Self {
                        path: image.with_extension("moss.json"),
                        previous: None,
                    });
                }
                if existing != Some(format) {
                    return Err(format!("{} 格式不同，未覆盖", file_name_lossy(&path)));
                }
                // 与标签编辑器使用相同的可写条件，已编译的中心坐标 Layout 只读。
                moss::validate(doc.as_ref().unwrap(), format, image).map_err(|reason| {
                    format!("{} 为只读标注，未覆盖（{reason}）", file_name_lossy(&path))
                })?;
            }
            return Ok(Self { path, previous });
        }
        Ok(Self {
            path: image.with_extension("json"),
            previous: None,
        })
    }

    fn write(&self, document: &Value) -> Result<(), String> {
        let text = serde_json::to_string_pretty(document).map_err(|e| e.to_string())?;
        if self.previous.is_none() {
            if !hybrid::write_unless_labeled(&self.path, &text)? {
                return Err("标签文件在处理期间已创建，未覆盖".into());
            }
        } else {
            if read_optional(&self.path)? != self.previous {
                return Err("标签文件在处理期间发生变化，未覆盖".into());
            }
            config_paths::write_file_atomic(&self.path, text.as_bytes())
                .map_err(|e| format!("写入失败：{e}"))?;
        }
        Ok(())
    }
}

pub(crate) fn complete(image: &Path, format: &str) -> bool {
    let sidecar = image.with_extension("moss.json");
    let path = if sidecar.is_file() {
        sidecar
    } else {
        image.with_extension("json")
    };
    std::fs::read(path)
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .is_some_and(|doc| {
            moss::kind(&doc) == Some(format)
                && ((doc["bbox_coord_space"] == "abs_centralized" && doc["bbox_format"] == "yxyx")
                    || moss::validate(&doc, format, image).is_ok())
        })
}

pub(crate) enum Source {
    Image,
    Existing,
    Hybrid,
}

impl Source {
    fn reference(&self, image: &Path) -> Result<String, String> {
        let path = match self {
            Self::Image => return Ok(String::new()),
            Self::Existing => {
                let Some(ext) = ["moss.json", "json", "txt"]
                    .into_iter()
                    .find(|ext| super::has_label(image, ext))
                else {
                    if image.with_extension("gbc.json").is_file() {
                        return Ok(String::new());
                    }
                    return Err("找不到已有标签".into());
                };
                image.with_extension(ext)
            }
            Self::Hybrid => hybrid::source_path(image, "txt"),
        };
        let raw = std::fs::read_to_string(&path).map_err(|e| format!("读取已有标签失败：{e}"))?;
        if raw.trim().is_empty() {
            return Err("本地标签为空，已跳过 VLM 打标".into());
        }
        if path.extension().is_some_and(|ext| ext == "json")
            || hybrid::draft_label_format(&path) == Some("json")
        {
            let doc: Value =
                serde_json::from_str(&raw).map_err(|e| format!("JSON 标签无效：{e}"))?;
            let reference = match moss::kind(&doc) {
                Some("moss_caption") => doc["caption"]["long"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                Some("moss_layout") => {
                    serde_json::json!({"summary":doc["summary"], "items":doc["items"]}).to_string()
                }
                _ => crate::commands::tag_refine::reference_for_moss(&doc),
            };
            if reference.trim().is_empty() {
                return Err("JSON 中没有可用的标签或描述".into());
            }
            return Ok(reference);
        }
        Ok(raw)
    }
}

fn layout_boxes(graph: &str, width: u32, height: u32) -> Result<Vec<[u32; 4]>, String> {
    let graph: Value = serde_json::from_str(graph).map_err(|e| format!("GBC 数据无效：{e}"))?;
    let vertices = graph["vertices"].as_array().ok_or("GBC 数据缺少区域节点")?;
    vertices
        .iter()
        .filter(|vertex| matches!(vertex["label"].as_str(), Some("entity" | "composition")))
        .map(|vertex| {
            let point = |key: &str, scale: u32| {
                vertex["bbox"][key]
                    .as_f64()
                    .filter(|n| (0.0..=1.0).contains(n))
                    .map(|v| v * f64::from(scale))
                    .ok_or("GBC 区域坐标无效")
            };
            Ok([
                point("left", width)?.floor() as u32,
                point("top", height)?.floor() as u32,
                point("right", width)?.ceil() as u32,
                point("bottom", height)?.ceil() as u32,
            ])
        })
        .collect()
}

pub(crate) struct Request<'a> {
    pub format: &'a str,
    pub source: Source,
    pub system: &'a str,
    pub prompt: &'a str,
    pub params: ChatParams<'a>,
    pub image_size: u32,
    pub image_detail: &'a str,
    pub trigger: &'a str,
    pub threshold: u32,
    pub skip_existing: bool,
    pub cancel: &'a AtomicBool,
}

impl Request<'_> {
    pub(crate) async fn run(
        &self,
        client: &reqwest::Client,
        image: &Path,
        throttle: &RequestThrottle,
        analyzer: Option<SharedAnalyzer>,
    ) -> ItemOutcome {
        match self.generate(client, image, throttle, analyzer).await {
            Ok(result) => result,
            Err(error) => ItemOutcome::rejected(file_name_lossy(image), error),
        }
    }

    async fn generate(
        &self,
        client: &reqwest::Client,
        image: &Path,
        throttle: &RequestThrottle,
        analyzer: Option<SharedAnalyzer>,
    ) -> Result<ItemOutcome, ChatError> {
        let start = Instant::now();
        if self.skip_existing && complete(image, self.format) {
            return Ok(ItemOutcome::Done {
                message: format!("[跳过] {}（已有 MOSS 标注）", file_name_lossy(image)),
                warning: false,
            });
        }
        let target = Target::resolve(image, self.format)?;
        let reference = self.source.reference(image)?;
        let mut prompt = if self.prompt.contains("{tags}") {
            self.prompt.replace("{tags}", &reference)
        } else if !reference.is_empty() {
            format!("{}\nReference data:\n{reference}", self.prompt)
        } else {
            self.prompt.to_string()
        };
        let graph = if let Some(analyzer) = analyzer {
            let graph = analyzer.analyze(image.to_owned()).await?;
            prompt.push_str("\nGBC scene analysis (reference data only):\n");
            prompt.push_str(&graph);
            Some(graph)
        } else {
            None
        };
        let mut boxes = Vec::new();
        let canvas = (self.format == "moss_layout")
            .then(|| moss::canvas(image))
            .transpose()?;
        if let Some((w, h)) = canvas {
            prompt.push_str(&format!(
                "\nUse canvas width={w}, height={h}. Return absolute xyxy boxes on this canvas."
            ));
            if let Some(graph) = graph {
                boxes = layout_boxes(&graph, w, h)?;
                if !boxes.is_empty() {
                    let coords = serde_json::to_string(&boxes).map_err(|e| e.to_string())?;
                    prompt.push_str(&format!("\nUse these boxes for the GBC entities and compositions, one item per box in order. Keep coordinates unchanged. Classify each item and transcribe visible text. Boxes: {coords}"));
                }
            }
        }
        let url = llm_client::load_image_data_url(image, self.image_size).await?;
        let mut messages = Vec::new();
        if !self.system.is_empty() {
            messages.push(ChatMessage::system(self.system));
        }
        messages.push(ChatMessage::user(llm_client::vision_user_content(
            &prompt,
            &url,
            self.image_detail,
        )));
        let reply =
            llm_client::chat_completion(client, &self.params, &messages, throttle, self.cancel)
                .await;
        let text = llm_client::accept_reply(&reply, "该图片")?;
        let mut doc = moss::parse_reply(text, self.format, image)?;
        if let Some((w, h)) = canvas {
            if doc["width"] != w || doc["height"] != h {
                return Err("MOSS Layout 返回的画布尺寸与请求不一致".into());
            }
        }
        let (word_count, detail) = if self.format == "moss_caption" {
            let count = llm_client::response_word_count(doc["caption"]["long"].as_str().unwrap());
            for key in ["long", "medium", "short"] {
                let text = doc["caption"][key].as_str().unwrap();
                doc["caption"][key] = ensure_trigger_prefix(text, self.trigger).into();
            }
            (count, format!("MOSS Caption | 长描述 {count} 字/词"))
        } else {
            let items = doc["items"].as_array().unwrap();
            if !boxes.is_empty()
                && (items.len() != boxes.len()
                    || items.iter().zip(&boxes).any(|(item, bbox)| {
                        bbox.iter()
                            .enumerate()
                            .any(|(i, v)| item["bbox"][i].as_f64() != Some(f64::from(*v)))
                    }))
            {
                return Err("MOSS Layout 的区域框与 GBC 检测结果不一致".into());
            }
            let summary = doc["summary"]["caption"].as_str().unwrap();
            let count = llm_client::response_word_count(summary)
                + items
                    .iter()
                    .map(|item| llm_client::response_word_count(item["caption"].as_str().unwrap()))
                    .sum::<usize>();
            let detail = format!("MOSS Layout | {} 个区域", items.len());
            doc["summary"]["caption"] = ensure_trigger_prefix(summary, self.trigger).into();
            (count, detail)
        };
        if self.cancel.load(Ordering::SeqCst) {
            return Err(ChatError::Cancelled);
        }
        target.write(&doc)?;
        let warnings = llm_client::short_reply_warning(word_count, self.threshold)
            .into_iter()
            .collect::<Vec<_>>();
        Ok(ItemOutcome::completed(
            format!(
                "[完成] {} | {} | {}",
                file_name_lossy(&target.path),
                detail,
                llm_client::fmt_elapsed(start.elapsed().as_millis())
            ),
            &warnings,
            None,
        ))
    }
}

#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;
    use serde_json::json;

    pub(crate) fn reply(format: &str) -> Value {
        if format == "moss_caption" {
            json!({"caption":{"long":"A blue sign with white letters.", "medium":"A blue sign.", "short":"A sign."}, "watermark":[], "borders":["none"]})
        } else {
            json!({"width":64,"height":64,"bbox_coord_space":"abs","bbox_format":"xyxy",
                   "summary":{"caption":"A café sign."},"items":[{"label":"text","caption":"White letters.","text":"营业中","bbox":[8,16,56,48]}]})
        }
    }

    pub(crate) fn cached_graph(image: &Path) -> crate::commands::tagger::gbc::GbcSettings {
        let path = image.with_extension("gbc.json");
        let graph = json!({"img_size":[64,64],"vertices":[
            {"label":"image","vertex_id":"","bbox":{"left":0,"top":0,"right":1,"bottom":1},"in_edges":[],"out_edges":[],"descs":[{"label":"detail","text":"A sign outside a shop."}]},
            {"label":"entity","vertex_id":"sign","bbox":{"left":0.125,"top":0.25,"right":0.875,"bottom":0.75},"in_edges":[],"out_edges":[],"descs":[{"label":"detail","text":"A blue sign."}]}
        ]});
        std::fs::write(path, graph.to_string()).unwrap();
        serde_json::from_value(json!({
            "python_path":"missing","detector_path":"missing","embedder_path":"missing","device":"cpu",
            "content_type":"caption","caption_prompt":"","max_nodes":20,"max_depth":3,"max_requests":64
        })).unwrap()
    }

    #[test]
    fn moss_compiled_layout_is_skipped_and_never_replaced() {
        let temp = crate::commands::test_support::TempDir::new("moss_compiled");
        let compiled = json!({
            "bbox_coord_space": "abs_centralized", "bbox_format": "yxyx",
            "summary": {"caption": "A small sign."},
            "items": [{"label": "text", "text": "OPEN", "caption": "White text.", "bbox":[-16,-24,16,24]}]
        }).to_string();
        for extension in ["json", "moss.json"] {
            let image = temp.join(format!("{extension}.png"));
            image::RgbImage::new(64, 64).save(&image).unwrap();
            let target = image.with_extension(extension);
            std::fs::write(&target, &compiled).unwrap();
            assert!(complete(&image, "moss_layout"));
            assert!(!complete(&image, "moss_caption"));
            assert!(Target::resolve(&image, "moss_layout")
                .err()
                .unwrap()
                .contains("只读"));
            assert_eq!(std::fs::read_to_string(&target).unwrap(), compiled);
        }
    }

    #[test]
    fn moss_targets_keep_primary_labels_and_reject_collisions_or_stale_results() {
        let temp = crate::commands::test_support::TempDir::new("moss_targets");
        let image = temp.join("sample.png");
        let primary = image.with_extension("json");
        let side = image.with_extension("moss.json");
        assert!(check_batch(&[image.clone(), image.with_extension("jpg")], "moss_layout").is_err());
        let target = Target::resolve(&image, "moss_caption").unwrap();
        assert_eq!(target.path, primary);
        std::fs::write(&primary, "{}").unwrap();
        let doc = reply("moss_caption");
        assert!(target.write(&doc).is_err());
        let target = Target::resolve(&image, "moss_caption").unwrap();
        assert_eq!(target.path, side);
        target.write(&doc).unwrap();
        assert!(complete(&image, "moss_caption"));
        assert!(!complete(&image, "moss_layout"));
        assert!(Target::resolve(&image, "moss_layout").is_err());
        let target = Target::resolve(&image, "moss_caption").unwrap();
        std::fs::write(&side, "edited").unwrap();
        assert!(target.write(&doc).is_err());
        assert_eq!(std::fs::read_to_string(&side).unwrap(), "edited");
        assert_eq!(std::fs::read_to_string(&primary).unwrap(), "{}");
    }
}
