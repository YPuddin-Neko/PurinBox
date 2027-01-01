//! OpenAI 兼容的 Chat Completions 客户端：标签精修、标签排序、LLM 打标共用。
//!
//! 只有一种协议：POST `{endpoint}/chat/completions`，Bearer 鉴权，取第一个 choice。
//! 审核拒绝（finish_reason 为 content_filter / safety）一律是错误；截断（finish_reason ==
//! "length"）和拒绝语由 `accept_reply` 统一判定——标签列表被截断就是残缺的，写盘会丢标签。
//! 这里还放着几个功能共用的回复处理与日志小工具（取标签行、耗时与增删摘要）。

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// 发给 VLM 的图片最长边，`image_data_url` 收到 0 时用它
const DEFAULT_IMAGE_MAX_SIDE: u32 = 1024;

/// 只调整本轮任务。网关的模型名可以带有渠道前缀。
pub(crate) fn adapt_image_detail<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    event: &'static str,
    model: &str,
    detail: &mut String,
) {
    let id = model.trim().rsplit('/').next().unwrap_or_default();
    if detail.trim() == "original" && id.eq_ignore_ascii_case("deepseek-v4.1-flash-1214") {
        *detail = "high".into();
        super::ProgressEvent::new("info", "为兼容当前模型，本次打标的图像细节从 original 调整为 high")
            .emit(app, event);
    }
}

/// 节流等待期间检查取消标志的间隔
const THROTTLE_POLL: Duration = Duration::from_millis(200);

/// 单次 LLM 请求的默认读超时（秒）；≤0（如 -1 或 0）表示不限超时
pub const DEFAULT_REQUEST_TIMEOUT_SEC: i32 = super::proxy_config::DEFAULT_LLM_READ_TIMEOUT_SEC as i32;

pub fn default_request_timeout_sec() -> i32 {
    DEFAULT_REQUEST_TIMEOUT_SEC
}

/// 将超时秒数转换为 reqwest 读超时（≤0 表示不限超时）
pub(crate) fn read_timeout_from_sec(timeout_sec: i32) -> Option<Duration> {
    if timeout_sec <= 0 {
        None
    } else {
        Some(Duration::from_secs(timeout_sec as u64))
    }
}

/// LLM 请求用的 HTTP 客户端（支持手动指定读超时秒数，≤0 表示不限超时）
pub(crate) fn llm_http_client_with_timeout(timeout_sec: i32) -> Result<reqwest::Client, String> {
    super::proxy_config::build_http_client_for_llm_with_timeout(read_timeout_from_sec(timeout_sec))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {}", e))
}

/// LLM 请求用的 HTTP 客户端：仅当开启 llm_proxy 时走应用内代理，默认读超时 300s
pub(crate) fn llm_http_client() -> Result<reqwest::Client, String> {
    llm_http_client_with_timeout(DEFAULT_REQUEST_TIMEOUT_SEC)
}

/// 拼接 `{endpoint}/{path}`；endpoint 末尾有没有 `/` 都行
fn api_url(endpoint: &str, path: &str) -> String {
    if endpoint.ends_with('/') {
        format!("{}{}", endpoint, path)
    } else {
        format!("{}/{}", endpoint, path)
    }
}

/// 一次请求的连接与采样参数，字段直接取自各功能的选项
#[derive(Debug, Clone, Copy)]
pub(crate) struct ChatParams<'a> {
    /// OpenAI 兼容基址，例如 `https://api.openai.com/v1`
    pub endpoint: &'a str,
    /// 为空时不发 Authorization 头
    pub api_key: &'a str,
    pub model: &'a str,
    pub temperature: f32,
    /// <= 0 时不发送，由服务商决定输出上限
    pub max_tokens: i32,
    /// 只在 (0, 1] 内发送
    pub top_p: f64,
}

/// 一条对话消息
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct ChatMessage {
    pub role: &'static str,
    pub content: serde_json::Value,
}

impl ChatMessage {
    pub(crate) fn system(text: impl Into<String>) -> Self {
        ChatMessage {
            role: "system",
            content: serde_json::Value::String(text.into()),
        }
    }

    /// content 可以是纯文本（String / &str），也可以是 `vision_user_content` 拼出的图文数组
    pub(crate) fn user(content: impl Into<serde_json::Value>) -> Self {
        ChatMessage {
            role: "user",
            content: content.into(),
        }
    }
}

/// 一次成功的回复
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ChatReply {
    /// 去掉首尾空白的回复正文，一定非空。content 为空时取 reasoning_content（Qwen3 等思维模型）
    pub text: String,
    pub finish_reason: Option<String>,
    /// 请求里发送的 max_tokens，没发送时为 None。截断时据此区分「用户设的上限太小」和服务商自身的上限
    pub max_tokens: Option<u32>,
}

impl ChatReply {
    /// 回复因输出长度上限被截断（finish_reason == "length"），正文是残缺的
    pub(crate) fn is_truncated(&self) -> bool {
        self.finish_reason.as_deref() == Some("length")
    }
}

/// `chat_completion` 的失败原因；Display 即给用户看的文案
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ChatError {
    /// 节流等待期间取消标志置位，请求没有发出
    Cancelled,
    /// finish_reason 为 content_filter / safety：服务商的内容安全审核拦下了这次请求。
    /// 默认文案不提具体对象，需要"该图片"之类措辞的调用方自己 match 这一项
    ContentFilter,
    /// 回空、截断或疑似安全拒绝，不能作为标签写入。
    ReplyWarning(String),
    /// 网络、HTTP 状态、响应解析等执行错误
    Other(String),
}

impl std::fmt::Display for ChatError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ChatError::Cancelled => f.write_str("已取消"),
            ChatError::ContentFilter => f.write_str("LLM 内容安全审核拒绝了该请求"),
            ChatError::ReplyWarning(message) | ChatError::Other(message) => f.write_str(message),
        }
    }
}

impl ChatError {
    pub(crate) fn is_warning(&self) -> bool {
        matches!(self, Self::ContentFilter | Self::ReplyWarning(_))
    }
}

impl From<String> for ChatError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl From<&str> for ChatError {
    fn from(message: &str) -> Self {
        Self::Other(message.into())
    }
}

impl From<ChatError> for String {
    fn from(e: ChatError) -> String {
        e.to_string()
    }
}

/// 全局请求起点节流：一个批任务的所有并发 worker 共享一个（放进 Arc）。
/// 第一次请求立即放行；之后相邻两次请求的发出时刻至少间隔 interval_ms，<= 0 不节流。
/// 等待期间持有内部锁，其他 worker 依次排在后面。
pub(crate) struct RequestThrottle {
    interval_ms: i64,
    last: tokio::sync::Mutex<Option<Instant>>,
}

impl RequestThrottle {
    pub(crate) fn new(interval_ms: i64) -> Self {
        RequestThrottle {
            interval_ms,
            last: tokio::sync::Mutex::new(None),
        }
    }

    /// 等到可以发下一个请求并占下这个时刻；等待期间每 200ms 检查一次取消，取消时返回 false
    pub(crate) async fn wait(&self, cancel: &AtomicBool) -> bool {
        if self.interval_ms <= 0 {
            return true;
        }

        let mut last = self.last.lock().await;
        if let Some(previous) = *last {
            let interval = Duration::from_millis(self.interval_ms as u64);
            let mut remaining = interval.saturating_sub(previous.elapsed());
            while !remaining.is_zero() {
                if cancel.load(Ordering::SeqCst) {
                    return false;
                }
                let step = remaining.min(THROTTLE_POLL);
                tokio::time::sleep(step).await;
                remaining -= step;
            }
        }

        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        *last = Some(Instant::now());
        true
    }
}

#[derive(Serialize)]
struct ChatRequest<'a> {
    model: &'a str,
    messages: &'a [ChatMessage],
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    temperature: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    top_p: Option<f64>,
}

#[derive(Deserialize)]
struct ChatResponse {
    choices: Vec<ChatChoice>,
}

#[derive(Deserialize)]
struct ChatChoice {
    message: ChatChoiceMessage,
    #[serde(default)]
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct ChatChoiceMessage {
    /// 一般是字符串；部分兼容端点返回分段数组 `[{"type": "text", "text": …}, …]`
    #[serde(default)]
    content: Option<serde_json::Value>,
    #[serde(default)]
    reasoning_content: Option<String>,
    #[serde(default)]
    refusal: Option<String>,
}

/// content 的正文：字符串原样取；分段数组拼接其中 type 为 text（或没写 type）的段，跳过思考等其他段
fn content_text(content: Option<serde_json::Value>) -> Option<String> {
    match content? {
        serde_json::Value::String(text) => Some(text),
        serde_json::Value::Array(parts) => Some(
            parts
                .iter()
                .filter(|part| part.get("type").is_none_or(|kind| kind == "text"))
                .filter_map(|part| part.get("text").and_then(serde_json::Value::as_str))
                .collect(),
        ),
        _ => None,
    }
}

fn safe_api_text<'a>(text: &'a str, api_key: &str) -> Option<&'a str> {
    let text = text.lines().next()?.trim();
    if text.is_empty() || text.chars().take(181).count() > 180
        || text.contains(['{', '}', '[', ']', '<', '>', '?', '='])
        || text.chars().any(char::is_control)
        || (!api_key.is_empty() && text.contains(api_key))
        || text.split_whitespace().any(|word| word.is_ascii() && word.len() > 64)
    {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    let unsafe_parts = [
        "://", "data:", "base64", "bearer", "authorization", "sk-", "api key",
        "api_key", "api-key", "apikey", "password", "secret", "token:", "prompt", "input:",
        "content:", "messages:", "request body", "提示词", "密钥",
    ];
    (!unsafe_parts.iter().any(|part| lower.contains(part))).then_some(text)
}

/// New API 会在错误末尾附加 (request id: …)，即使前面是多行参数校验信息。
fn split_request_id(message: &str) -> (&str, Option<&str>) {
    let suffix = message.trim_end().strip_suffix(')').and_then(|s| s.rsplit_once('('));
    if let Some((reason, id)) = suffix.and_then(|(reason, part)| {
        let (key, id) = part.split_once(':')?;
        key.trim().eq_ignore_ascii_case("request id").then_some((reason, id))
    }) {
        return (reason.trim_end(), Some(id.trim()));
    }
    (message, None)
}

/// 只摘取错误字段，禁止把上游回显的图文请求、验证对象或整页 HTML 写入日志。
async fn api_error(response: reqwest::Response, api_key: &str) -> ChatError {
    let status = response.status();
    let valid_id = |id: &&str| {
        !id.is_empty() && id.len() <= 96 && !id.to_ascii_lowercase().starts_with("sk-")
            && (api_key.is_empty() || !id.contains(api_key))
            && id.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
    };
    let header_id = ["new-api-request-id", "x-new-api-request-id", "x-oneapi-request-id", "x-request-id"]
        .into_iter()
        .filter_map(|name| response.headers().get(name)?.to_str().ok())
        .find(valid_id)
        .map(str::to_owned);
    let root = match response.bytes().await {
        Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes)
            .unwrap_or_else(|_| String::from_utf8_lossy(&bytes).into_owned().into()),
        Err(_) => "读取错误响应失败".into(),
    };
    let error = root.get("error").unwrap_or(&root);
    let code = error["code"].as_str();
    if matches!(code, Some("content_filter" | "content_policy_violation" | "ResponsibleAIPolicyViolation" | "safety")) {
        return ChatError::ContentFilter;
    }

    let message = error["message"].as_str()
        .or_else(|| error["detail"].as_str())
        .or_else(|| error.as_str())
        .unwrap_or_default();
    let (message, suffix_id) = split_request_id(message);
    let request_id = header_id.as_deref().or_else(|| {
        [root["request_id"].as_str(), error["request_id"].as_str(), suffix_id]
            .into_iter().flatten().find(valid_id)
    });

    // 联合类型校验会先列出 role 等无关分支的错误，只匹配明确指向图像细节的字段。
    let detail_error = error["detail"].as_array().and_then(|errors| errors.iter().find(|e| {
        e["loc"].as_array().is_some_and(|loc| matches!(loc.as_slice(),
            [.., field, name] if field == "image_url" && name == "detail"))
    }));
    let reason = if matches!(status.as_u16(), 400 | 422) && (
        error["param"].as_str().is_some_and(|s| s.ends_with("image_url.detail"))
        || detail_error.is_some() || message.contains("image_url.detail")
        || message.contains("'image_url', 'detail'")
    ) {
        if detail_error.is_some_and(|e| e["type"] == "extra_forbidden")
            || message.contains("extra_forbidden") || code == Some("unknown_parameter")
            || message.split_whitespace().next().is_some_and(|s| s.eq_ignore_ascii_case("unknown"))
        {
            "图像细节（image_url.detail）不受支持，请选择“不指定”"
        } else {
            "图像细节（image_url.detail）不受支持，请选择“高（high）”或“不指定”"
        }
    } else if message.contains("validation error") || error["detail"].is_array() {
        "请求参数校验失败"
    } else {
        safe_api_text(message, api_key)
            .or_else(|| code.and_then(|s| safe_api_text(s, api_key)))
            .unwrap_or("服务端未返回可显示的错误说明")
    };
    let mut summary = format!("API 错误 ({status}): {reason}");
    if let Some(id) = request_id {
        summary.push_str(&format!(" · 请求 ID {id}"));
    }
    ChatError::Other(summary)
}

/// 发一次 Chat Completions 请求。
///
/// 依次：节流等待（取消返回 `Cancelled`）→ POST `{endpoint}/chat/completions` →
/// 非 2xx 返回安全的错误摘要 → 取第一个 choice → 审核拒绝返回 `ContentFilter` →
/// content 为空时取 reasoning_content，两者都为空报错。
///
/// 请求发出后不再观察取消：要中途放弃，调用方用 `select!` 包住整个单项任务（`llm_batch` 即如此）。
/// 截断和拒绝语（"I'm sorry…"）不在这里判定，调用方用 `accept_reply` 校验结果。
pub(crate) async fn chat_completion(
    client: &reqwest::Client,
    params: &ChatParams<'_>,
    messages: &[ChatMessage],
    throttle: &RequestThrottle,
    cancel: &AtomicBool,
) -> Result<ChatReply, ChatError> {
    if !throttle.wait(cancel).await {
        return Err(ChatError::Cancelled);
    }

    let max_tokens = (params.max_tokens > 0).then_some(params.max_tokens as u32);
    let body = ChatRequest {
        model: params.model,
        messages,
        max_tokens,
        temperature: params.temperature,
        top_p: (params.top_p > 0.0 && params.top_p <= 1.0).then_some(params.top_p),
    };
    let mut request = client
        .post(api_url(params.endpoint, "chat/completions"))
        .json(&body);
    if !params.api_key.is_empty() {
        request = request.bearer_auth(params.api_key);
    }

    let response = request
        .send()
        .await
        .map_err(|e| ChatError::Other(format!("API 请求失败: {}", e.without_url())))?;
    if !response.status().is_success() {
        return Err(api_error(response, params.api_key).await);
    }
    let parsed: ChatResponse = response
        .json()
        .await
        .map_err(|e| ChatError::Other(format!("解析响应失败: {}", e.without_url())))?;
    let choice = parsed
        .choices
        .into_iter()
        .next()
        .ok_or_else(|| ChatError::ReplyWarning("API 未返回任何结果".to_string()))?;

    if matches!(
        choice.finish_reason.as_deref(),
        Some("content_filter") | Some("safety")
    ) {
        return Err(ChatError::ContentFilter);
    }
    if choice.message.refusal.as_deref().is_some_and(|text| !text.trim().is_empty()) {
        return Err(ChatError::ContentFilter);
    }

    let non_empty = |s: Option<String>| s.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    let text = non_empty(content_text(choice.message.content))
        .or_else(|| non_empty(choice.message.reasoning_content));
    let Some(text) = text else {
        // 思维模型把输出上限用在推理上时，正文和 reasoning_content 可能都是空的
        let message = if choice.finish_reason.as_deref() == Some("length") {
            "API 返回空内容（输出达到长度上限被截断）"
        } else {
            "API 返回空内容"
        };
        return Err(ChatError::ReplyWarning(message.to_string()));
    };

    Ok(ChatReply {
        text,
        finish_reason: choice.finish_reason,
        max_tokens,
    })
}

#[derive(Deserialize)]
struct ModelsResponse {
    data: Vec<ModelEntry>,
}

#[derive(Deserialize)]
struct ModelEntry {
    id: String,
}

/// GET `{endpoint}/models`，返回按字典序排好的模型 id
pub(crate) async fn list_models(
    client: &reqwest::Client,
    endpoint: &str,
    api_key: &str,
) -> Result<Vec<String>, String> {
    let mut request = client.get(api_url(endpoint, "models"));
    if !api_key.is_empty() {
        request = request.bearer_auth(api_key);
    }
    // Debug 格式带出底层原因（DNS、TLS、连接被拒），Display 只有一句 "error sending request"
    let response = request
        .send()
        .await
        .map_err(|e| format!("请求模型列表失败: {:?}", e.without_url()))?;
    if !response.status().is_success() {
        return Err(api_error(response, api_key).await.to_string());
    }
    let models: ModelsResponse = response
        .json()
        .await
        .map_err(|e| format!("解析模型列表失败: {}", e.without_url()))?;
    let mut ids: Vec<String> = models.data.into_iter().map(|m| m.id).collect();
    ids.sort();
    Ok(ids)
}

/// 读图并编码成发给 VLM 的 JPEG data URL。
///
/// 按文件内容识别格式（扩展名写错的图也能读）；最长边超过 max_side 时等比缩到 max_side
/// （0 按 `DEFAULT_IMAGE_MAX_SIDE`）；透明图按白底拍平——JPEG 不接受 alpha，直接丢掉会让透明区变成脏色。
/// 阻塞函数：解码、缩放、编码都是 CPU 密集操作，异步代码里用 `load_image_data_url`。
fn image_data_url(path: &Path, max_side: u32) -> Result<String, String> {
    let max_side = if max_side > 0 {
        max_side
    } else {
        DEFAULT_IMAGE_MAX_SIDE
    };
    use image::ImageDecoder;
    let mut decoder = image::ImageReader::open(path)
        .map_err(|e| format!("读取图片失败: {}", e))?
        .with_guessed_format()
        .map_err(|e| format!("无法识别图片格式: {}", e))?
        .into_decoder()
        .map_err(|e| format!("无法解码图片: {}", e))?;
    let orientation = decoder.orientation().map_err(|e| format!("无法读取图片方向: {}", e))?;
    let mut img = image::DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("无法解码图片: {}", e))?;
    img.apply_orientation(orientation);

    let img = if img.width() > max_side || img.height() > max_side {
        img.resize(max_side, max_side, image::imageops::FilterType::Lanczos3)
    } else {
        img
    };
    let img = super::flatten_to_rgb_white(img);

    let mut buf = std::io::Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Jpeg)
        .map_err(|e| format!("编码图片失败: {}", e))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(buf.get_ref());
    Ok(format!("data:image/jpeg;base64,{}", b64))
}

/// `image_data_url` 放进阻塞线程池执行，批量任务里不占异步执行器线程
pub(crate) async fn load_image_data_url(path: &Path, max_side: u32) -> Result<String, String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || image_data_url(&path, max_side))
        .await
        .map_err(|e| format!("图片处理任务失败: {}", e))?
}

/// 图文 user 消息的 content：`[{text}, {image_url}]`。
/// detail（low / high / original / auto）去掉空白后为空时整个字段不发——
/// Gemini 兼容层等不认识它的端点会因未知字段报错
pub(crate) fn vision_user_content(text: &str, data_url: &str, detail: &str) -> serde_json::Value {
    let mut image_url = serde_json::json!({ "url": data_url });
    let detail = detail.trim();
    if !detail.is_empty() {
        image_url["detail"] = serde_json::Value::String(detail.to_string());
    }
    serde_json::json!([
        { "type": "text", "text": text },
        { "type": "image_url", "image_url": image_url }
    ])
}

/// 校验 `chat_completion` 的结果并取出回复正文。错误文案以 `subject`（如 "该图片"、"该标签文件"）为主语：
/// - 内容审核拦截：「LLM 内容安全审核拒绝了{subject}」；
/// - 截断（finish_reason == "length"）：正文残缺，写盘会丢内容，报错丢弃；
///   请求设置了 max_tokens 时提示调大它，否则是服务商自身的输出上限；
/// - 拒绝语：见 `reject_refusal`；
/// - 其余错误原样转成文本（取消为「已取消」）。
///
/// 用法：`let reply = chat_completion(..).await; let text = accept_reply(&reply, "该图片")?;`
pub(crate) fn accept_reply<'a>(
    reply: &'a Result<ChatReply, ChatError>,
    subject: &str,
) -> Result<&'a str, ChatError> {
    let text = accept_reply_unscreened(reply, subject)?;
    reject_refusal(text, subject)?;
    Ok(text)
}

/// 同 `accept_reply`，但不对整段回复做拒绝语判定：按段解析的回复（标签细化的标记格式）里，
/// 自然语言段的正常句子也可能含拒绝措辞，由调用方逐段调用 `reject_refusal`。
pub(crate) fn accept_reply_unscreened<'a>(
    reply: &'a Result<ChatReply, ChatError>,
    subject: &str,
) -> Result<&'a str, ChatError> {
    let reply = reply.as_ref().map_err(|error| match error {
        ChatError::ContentFilter => ChatError::ReplyWarning(format!("LLM 内容安全审核拒绝了{}", subject)),
        other => other.clone(),
    })?;
    if reply.is_truncated() {
        return Err(ChatError::ReplyWarning(match reply.max_tokens {
            Some(limit) => format!(
                "回复达到 max_tokens 上限（{}）被截断，已丢弃，请调大 max_tokens",
                limit
            ),
            None => "回复超出了服务商的输出长度上限，已丢弃".to_string(),
        }));
    }
    Ok(&reply.text)
}

/// 模型因内容安全审核拒绝时的典型措辞（小写匹配）
const REFUSAL_MARKERS: [&str; 18] = [
    "i'm sorry",
    "i am sorry",
    "i cannot",
    "i can't",
    "i'm unable",
    "i am unable",
    "unable to assist",
    "cannot assist",
    "can't assist",
    "cannot help",
    "can't help",
    "cannot provide",
    "can't provide",
    "against my",
    "content policy",
    "抱歉",
    "无法处理",
    "不能提供",
];

/// 判断整段回复是不是"模型拒绝了"（NSFW 触发安全审核等）。
///
/// 用逗号数量区分标签列表和短拒绝语，减少包含拒绝词的正常标签列表被误判。
fn looks_like_refusal(content: &str) -> bool {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.matches(',').count() >= 3 || trimmed.matches('，').count() >= 3 {
        return false;
    }
    let lower = trimmed.to_lowercase();
    REFUSAL_MARKERS.iter().any(|m| lower.contains(m))
}

/// 像是模型拒绝了（疑似内容安全审核）就返回带摘录的错误：
/// "LLM 拒绝处理{subject}（疑似内容安全审核）: {前 80 字}"。subject 例如 "该图片"、"该标签文件"
pub(crate) fn reject_refusal(text: &str, subject: &str) -> Result<(), ChatError> {
    if looks_like_refusal(text) {
        let excerpt: String = text.trim().chars().take(80).collect();
        return Err(ChatError::ReplyWarning(format!(
            "LLM 拒绝处理{}（疑似内容安全审核）: {}",
            subject, excerpt
        )));
    }
    Ok(())
}

/// 汉字逐字计数，其余字母和数字按词计数；空白、标点不计入长度。
pub(crate) fn response_word_count(text: &str) -> usize {
    let mut count = 0;
    let mut in_word = false;
    for ch in text.chars() {
        let is_han = matches!(ch,
            '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'
            | '\u{20000}'..='\u{2ffff}' | '\u{30000}'..='\u{323af}'
        );
        if is_han {
            count += 1;
            in_word = false;
        } else if ch.is_alphanumeric() {
            if !in_word {
                count += 1;
            }
            in_word = true;
        } else if !matches!(ch, '\'' | '\u{2019}') {
            in_word = false;
        }
    }
    count
}

pub(crate) fn default_short_reply_threshold() -> u32 {
    100
}

pub(crate) fn short_reply_warning(count: usize, threshold: u32) -> Option<String> {
    let threshold = threshold.clamp(1, 500) as usize;
    (count < threshold).then(|| "疑似截断".to_string())
}

/// 无标记格式的回复：多行时取最长的含逗号行，没有含逗号的行就原样返回
pub(crate) fn pick_tag_line(text: &str) -> &str {
    if !text.contains('\n') {
        return text;
    }
    text.lines()
        .filter(|l| l.contains(','))
        .max_by_key(|l| l.len())
        .unwrap_or(text)
}

/// 日志里的耗时：不足 1 秒写毫秒，否则保留一位小数的秒
pub(crate) fn fmt_elapsed(ms: u128) -> String {
    if ms >= 1000 {
        format!("{:.1}s", ms as f64 / 1000.0)
    } else {
        format!("{}ms", ms)
    }
}

/// `{label}: a, b, c` 形式的增删摘要，最多列 5 个，超出时注明总数；没有标签时返回 None
pub(crate) fn summarize_tags(label: &str, tags: &[&str]) -> Option<String> {
    if tags.is_empty() {
        return None;
    }
    let shown: Vec<&str> = tags.iter().take(5).copied().collect();
    let suffix = if tags.len() > 5 {
        format!("等{}个", tags.len())
    } else {
        String::new()
    };
    Some(format!("{}: {}{}", label, shown.join(", "), suffix))
}

/// 测试用的 OpenAI 兼容 mock 服务器（tag_sort 等模块的测试也用它）。
/// 返回的 `TestServer` 由测试持有，drop 时关闭；`url` 已是 OpenAI 兼容基址（`…/v1`）
#[cfg(test)]
pub(crate) mod test_support {
    use crate::commands::test_support::{serve_once, write_response, TestServer};

    /// 直连本地 mock 的客户端：不读应用的代理配置，也不吃系统代理环境变量
    pub(crate) fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    /// 只答一次的服务器；`/chat/completions` 等路径由被测代码自己拼
    pub(crate) fn serve_status(
        status: &'static str,
        content_type: &'static str,
        body: Vec<u8>,
    ) -> TestServer {
        let mut server =
            serve_once(move |stream, _, _| write_response(stream, status, content_type, &body));
        server.url.push_str("/v1");
        server
    }

    /// 200 + 任意 JSON 响应体
    pub(crate) fn serve_json(body: serde_json::Value) -> TestServer {
        serve_status("200 OK", "application/json", body.to_string().into_bytes())
    }

    /// 200 + 单个 choice：`{message: {content}, finish_reason}`，content 为 None 时发 null
    pub(crate) fn serve_chat_reply(content: Option<&str>, finish_reason: &str) -> TestServer {
        serve_json(serde_json::json!({
            "choices": [{
                "message": {"role": "assistant", "content": content},
                "finish_reason": finish_reason
            }]
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{client, serve_chat_reply, serve_json, serve_status};
    use super::*;
    use crate::commands::test_support::TempDir;
    use serde_json::json;

    const WAIT: Duration = Duration::from_secs(5);
    static NOT_CANCELLED: AtomicBool = AtomicBool::new(false);

    fn params(endpoint: &str) -> ChatParams<'_> {
        ChatParams {
            endpoint,
            api_key: "sk-test",
            model: "mock-model",
            temperature: 0.3,
            max_tokens: -1,
            top_p: 0.0,
        }
    }

    async fn ask(endpoint: &str) -> Result<ChatReply, ChatError> {
        chat_completion(
            &client(),
            &params(endpoint),
            &[ChatMessage::user("hello")],
            &RequestThrottle::new(-1),
            &NOT_CANCELLED,
        )
        .await
    }

    #[tokio::test]
    async fn posts_to_chat_completions_with_bearer_and_minimal_body() {
        let server = serve_chat_reply(Some("  1girl, solo  \n"), "stop");
        let reply = chat_completion(
            &client(),
            &params(&server.url),
            &[ChatMessage::system("sys"), ChatMessage::user("hello")],
            &RequestThrottle::new(-1),
            &NOT_CANCELLED,
        )
        .await
        .unwrap();
        assert_eq!(
            reply,
            ChatReply {
                text: "1girl, solo".into(),
                finish_reason: Some("stop".into()),
                max_tokens: None,
            }
        );
        assert!(!reply.is_truncated());

        let req = server.requests.recv_timeout(WAIT).unwrap();
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/v1/chat/completions");
        assert_eq!(req.header("authorization"), Some("Bearer sk-test"));
        assert_eq!(req.header("content-type"), Some("application/json"));
        // max_tokens <= 0、top_p 不在 (0, 1] 时不发送
        assert_eq!(
            req.json(),
            json!({
                "model": "mock-model",
                "messages": [
                    {"role": "system", "content": "sys"},
                    {"role": "user", "content": "hello"}
                ],
                "temperature": 0.3
            })
        );
    }

    #[tokio::test]
    async fn sends_limits_when_set_and_no_auth_without_key() {
        let server = serve_chat_reply(Some("ok"), "stop");
        let p = ChatParams {
            api_key: "",
            max_tokens: 512,
            top_p: 0.9,
            ..params(&server.url)
        };
        chat_completion(
            &client(),
            &p,
            &[ChatMessage::user("hi")],
            &RequestThrottle::new(-1),
            &NOT_CANCELLED,
        )
        .await
        .unwrap();
        let req = server.requests.recv_timeout(WAIT).unwrap();
        assert_eq!(req.header("authorization"), None);
        assert_eq!(req.json()["max_tokens"], 512);
        assert_eq!(req.json()["top_p"], 0.9);
    }

    /// 兼容端点把 content 拆成分段数组时，拼接文本段，跳过思考段
    #[tokio::test]
    async fn content_parts_are_joined() {
        let server = serve_json(json!({"choices": [{
            "message": {"content": [
                {"type": "thinking", "text": "hidden"},
                {"type": "text", "text": " 1girl, "},
                {"text": "solo "},
                {"type": "image_url", "image_url": {"url": "x"}}
            ]},
            "finish_reason": "stop"
        }]}));
        assert_eq!(ask(&server.url).await.unwrap().text, "1girl, solo");

        // 只有非文本段时按空内容处理，退回 reasoning_content
        let server = serve_json(json!({"choices": [{
            "message": {"content": [{"type": "thinking", "text": "x"}], "reasoning_content": "fallback"},
            "finish_reason": "stop"
        }]}));
        assert_eq!(ask(&server.url).await.unwrap().text, "fallback");
    }

    #[tokio::test]
    async fn falls_back_to_reasoning_content() {
        let server = serve_json(json!({"choices": [{
            "message": {"content": "  ", "reasoning_content": " thought answer "},
            "finish_reason": "stop"
        }]}));
        assert_eq!(ask(&server.url).await.unwrap().text, "thought answer");
    }

    #[tokio::test]
    async fn content_filter_and_safety_are_errors_even_with_text() {
        for reason in ["content_filter", "safety"] {
            let server = serve_chat_reply(Some("partial text"), reason);
            assert_eq!(
                ask(&server.url).await,
                Err(ChatError::ContentFilter),
                "{reason}"
            );
        }
        assert_eq!(
            String::from(ChatError::ContentFilter),
            "LLM 内容安全审核拒绝了该请求"
        );
    }

    /// 截断不是错误，交给调用方判断
    #[tokio::test]
    async fn truncated_reply_is_returned_for_the_caller_to_judge() {
        let server = serve_chat_reply(Some("1girl, so"), "length");
        let reply = ask(&server.url).await.unwrap();
        assert!(reply.is_truncated());
        assert_eq!(reply.text, "1girl, so");
    }

    #[tokio::test]
    async fn empty_reply_is_a_warning() {
        let server = serve_chat_reply(None, "stop");
        assert_eq!(
            ask(&server.url).await,
            Err(ChatError::ReplyWarning("API 返回空内容".into()))
        );
        let server = serve_chat_reply(Some(""), "length");
        assert_eq!(
            ask(&server.url).await,
            Err(ChatError::ReplyWarning(
                "API 返回空内容（输出达到长度上限被截断）".into()
            ))
        );
    }

    #[tokio::test]
    async fn http_and_protocol_errors_are_reported() {
        let server = serve_status("500 Internal Server Error", "text/plain", b"boom".to_vec());
        assert_eq!(
            ask(&server.url).await,
            Err(ChatError::Other(
                "API 错误 (500 Internal Server Error): boom".into()
            ))
        );

        let server = serve_json(json!({"choices": []}));
        assert_eq!(
            ask(&server.url).await,
            Err(ChatError::ReplyWarning("API 未返回任何结果".into()))
        );

        let server = serve_status("200 OK", "application/json", b"not json".to_vec());
        match ask(&server.url).await {
            Err(ChatError::Other(m)) => assert!(m.starts_with("解析响应失败"), "{m}"),
            other => panic!("应解析失败: {other:?}"),
        }
    }

    #[tokio::test]
    async fn validation_logs_identify_the_field_and_request_without_echoing_the_image() {
        let message = format!(
            "27 validation errors:\nrole must be system\ninput: data:image/jpeg;base64,{}\n\
             'loc': ('body', 'messages', 1, 'image_url', 'detail') (request id: req-42)",
            "A".repeat(128 * 1024)
        );
        let server = serve_status("400 Bad Request", "application/json",
            json!({"error":{"message":message}}).to_string().into_bytes());
        let err = ask(&server.url).await.unwrap_err().to_string();
        assert!(err.contains("400") && err.contains("image_url.detail") && err.contains("high"));
        assert!(err.ends_with("请求 ID req-42"));
        assert!(!err.contains("role") && !err.contains("base64") && err.len() < 300);

        let server = serve_status("422 Unprocessable Entity", "application/json",
            json!({"detail":[{"loc":["body","image_url","detail"],"input":"secret"}]}).to_string().into_bytes());
        let err = ask(&server.url).await.unwrap_err().to_string();
        assert!(err.contains("image_url.detail") && !err.contains("secret"));
    }

    #[tokio::test]
    async fn api_errors_keep_safe_reasons_and_request_ids() {
        let server = serve_status("503 Service Unavailable", "application/json",
            json!({"error":{"message":"模型服务暂时不可用","request_id":"upstream.32"}}).to_string().into_bytes());
        let err = ask(&server.url).await.unwrap_err().to_string();
        assert!(err.contains("503") && err.contains("模型服务暂时不可用") && err.ends_with("upstream.32"));

        let server = serve_status("403 Forbidden", "application/json",
            br#"{"error":{"code":"content_filter","message":"blocked"}}"#.to_vec());
        assert_eq!(ask(&server.url).await, Err(ChatError::ContentFilter));

        let server = serve_status("400 Bad Request", "application/json",
            br#"{"error":{"message":"invalid temperature"},"request_id":"req-other"}"#.to_vec());
        let err = ask(&server.url).await.unwrap_err().to_string();
        assert!(err.contains("invalid temperature") && err.ends_with("req-other") && !err.contains("图像细节"));
    }

    #[tokio::test]
    async fn model_list_errors_do_not_expose_sensitive_response_data() {
        use std::io::Write;
        for reason in [
            "Authorization: Bearer private", "api_key: private", "https://example.com/?key=private",
            "data:image/png;base64,private", "prompt: private", "echo sk-test",
            "Prompt：private", "api_key is private",
        ] {
            let server = crate::commands::test_support::serve_once(move |stream, _, _| {
                let body = json!({"error":{"message":reason,"code":"auth_failed"}}).to_string();
                write!(stream, "HTTP/1.1 401 Unauthorized\r\nNew-Api-Request-Id: SK-private\r\nX-Oneapi-Request-Id: req-123\r\n\
                    Content-Length: {}\r\n\r\n{}", body.len(), body).unwrap();
            });
            let err = list_models(&client(), &server.url, "sk-test").await.unwrap_err();
            assert!(err.contains("401") && err.ends_with("req-123") && err.contains("auth_failed"));
            assert!(!err.contains("private") && !err.contains("sk-test"));
        }
    }

    #[tokio::test]
    async fn cancel_during_throttle_skips_the_request() {
        let throttle = RequestThrottle::new(60_000);
        let cancel = AtomicBool::new(false);
        assert!(throttle.wait(&cancel).await, "第一次请求立即放行");
        cancel.store(true, Ordering::SeqCst);
        let start = Instant::now();
        // 端口 9 不会有人应答：取消后根本不该发请求
        let result = chat_completion(
            &client(),
            &params("http://127.0.0.1:9/v1"),
            &[ChatMessage::user("hi")],
            &throttle,
            &cancel,
        )
        .await;
        assert_eq!(result, Err(ChatError::Cancelled));
        assert_eq!(String::from(ChatError::Cancelled), "已取消");
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn throttle_spaces_request_starts() {
        let cancel = AtomicBool::new(false);
        let throttle = RequestThrottle::new(150);
        let start = Instant::now();
        assert!(throttle.wait(&cancel).await);
        assert!(start.elapsed() < Duration::from_millis(100), "第一次不等");
        assert!(throttle.wait(&cancel).await);
        assert!(
            start.elapsed() >= Duration::from_millis(150),
            "第二次至少隔一个间隔"
        );

        let unthrottled = RequestThrottle::new(0);
        let start = Instant::now();
        for _ in 0..3 {
            assert!(unthrottled.wait(&cancel).await);
        }
        assert!(start.elapsed() < Duration::from_millis(100));
    }

    #[tokio::test]
    async fn list_models_returns_sorted_ids() {
        let server = serve_json(json!({"data": [{"id": "b-model"}, {"id": "a-model"}]}));
        let ids = list_models(&client(), &server.url, "sk-test")
            .await
            .unwrap();
        assert_eq!(ids, vec!["a-model", "b-model"]);
        let req = server.requests.recv_timeout(WAIT).unwrap();
        assert_eq!(
            (req.method.as_str(), req.path.as_str()),
            ("GET", "/v1/models")
        );
        assert_eq!(req.header("authorization"), Some("Bearer sk-test"));
    }

    #[test]
    fn api_url_joins_with_one_slash() {
        assert_eq!(api_url("https://x/v1", "models"), "https://x/v1/models");
        assert_eq!(
            api_url("https://x/v1/", "chat/completions"),
            "https://x/v1/chat/completions"
        );
    }

    fn decode_data_url(url: &str) -> image::DynamicImage {
        let b64 = url
            .strip_prefix("data:image/jpeg;base64,")
            .expect("应是 JPEG data URL");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        assert_eq!(
            image::guess_format(&bytes).unwrap(),
            image::ImageFormat::Jpeg
        );
        image::load_from_memory(&bytes).unwrap()
    }

    #[test]
    fn vlm_preview_matches_oriented_layout_canvas() {
        let dir = TempDir::new("moss_exif");
        let path = dir.join("rotated.jpg");
        image::RgbImage::new(64, 32).save(&path).unwrap();
        let jpeg = std::fs::read(&path).unwrap();
        let mut rotated = jpeg[..2].to_vec();
        // JPEG APP1，EXIF Orientation = 6（顺时针 90°）。
        rotated.extend_from_slice(&[0xff, 0xe1, 0, 34]);
        rotated.extend_from_slice(b"Exif\0\0II");
        rotated.extend_from_slice(&[42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0]);
        rotated.extend_from_slice(&jpeg[2..]);
        std::fs::write(&path, rotated).unwrap();
        let img = decode_data_url(&image_data_url(&path, 16).unwrap());
        assert_eq!((img.width(), img.height()), (8, 16));
        assert_eq!(crate::commands::tagger::gbc::image_oriented_size(&path).unwrap(), (32, 64));
    }

    /// 扩展名写错的透明 PNG：按内容识别、等比缩小、透明区拍成白色
    #[tokio::test]
    async fn image_data_url_sniffs_format_resizes_and_flattens() {
        let dir = TempDir::new("llm_image");
        let path = dir.join("actually_png.jpg");
        image::RgbaImage::from_fn(64, 32, |x, _| {
            if x < 32 {
                image::Rgba([0, 0, 0, 0])
            } else {
                image::Rgba([200, 30, 30, 255])
            }
        })
        .save_with_format(&path, image::ImageFormat::Png)
        .unwrap();

        let img = decode_data_url(&image_data_url(&path, 16).unwrap());
        assert_eq!((img.width(), img.height()), (16, 8));
        let corner = img.to_rgb8().get_pixel(0, 0).0;
        assert!(
            corner.iter().all(|&c| c > 240),
            "透明区应是白色: {corner:?}"
        );

        // 0 按缺省最长边，小图不放大；异步版结果一致
        let small = decode_data_url(&load_image_data_url(&path, 0).await.unwrap());
        assert_eq!((small.width(), small.height()), (64, 32));
    }

    #[test]
    fn image_data_url_reports_unreadable_files() {
        let dir = TempDir::new("llm_bad_image");
        let missing = image_data_url(&dir.join("missing.png"), 512).unwrap_err();
        assert!(missing.starts_with("读取图片失败"), "{missing}");
        let garbage = dir.join("garbage.png");
        std::fs::write(&garbage, b"definitely not an image").unwrap();
        let err = image_data_url(&garbage, 512).unwrap_err();
        assert!(err.starts_with("无法解码图片"), "{err}");
    }

    #[test]
    fn image_detail_compatibility_is_scoped_to_model_and_original() {
        let app = tauri::test::mock_app();
        for (model, selected, expected) in [
            ("基元律动/deepseek-v4.1-flash-1214", "original", "high"),
            ("DeepSeek-V4.1-Flash-1214", "original", "high"),
            ("deepseek-v4.1-flash-1214", "", ""),
            ("deepseek-v4.1-flash-1214", "auto", "auto"),
            ("deepseek-v4.1-flash-1214", "low", "low"),
            ("deepseek-v4.1-flash-1214-other", "original", "original"),
            ("another-model", "original", "original"),
        ] {
            let mut detail = selected.to_owned();
            adapt_image_detail(app.handle(), "detail-test", model, &mut detail);
            assert_eq!(detail, expected, "{model} {selected}");
        }
    }

    #[test]
    fn vision_content_omits_blank_detail() {
        assert_eq!(
            vision_user_content("describe", "data:image/jpeg;base64,AA", " high "),
            json!([
                {"type": "text", "text": "describe"},
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AA", "detail": "high"}}
            ])
        );
        let content = vision_user_content("describe", "data:x", "  ");
        assert!(content[1]["image_url"].get("detail").is_none());
        assert_eq!(
            ChatMessage::user(content.clone()),
            ChatMessage {
                role: "user",
                content
            }
        );
    }

    fn reply(text: &str, finish_reason: &str, max_tokens: Option<u32>) -> ChatReply {
        ChatReply {
            text: text.into(),
            finish_reason: Some(finish_reason.into()),
            max_tokens,
        }
    }

    #[test]
    fn accept_reply_maps_filter_truncation_and_refusal() {
        let ok = Ok(reply("1girl, solo", "stop", Some(256)));
        assert_eq!(accept_reply(&ok, "该图片"), Ok("1girl, solo"));
        assert_eq!(accept_reply_unscreened(&ok, "该图片"), Ok("1girl, solo"));

        assert_eq!(
            accept_reply(&Err(ChatError::ContentFilter), "该标签文件"),
            Err(ChatError::ReplyWarning("LLM 内容安全审核拒绝了该标签文件".into()))
        );
        assert_eq!(
            accept_reply(&Err(ChatError::Cancelled), "该图片"),
            Err(ChatError::Cancelled)
        );
        assert_eq!(
            accept_reply(&Err(ChatError::Other("API 错误 (500)".into())), "该图片"),
            Err(ChatError::Other("API 错误 (500)".into()))
        );

        assert_eq!(
            accept_reply(&Ok(reply("1girl, so", "length", Some(64))), "该图片"),
            Err(ChatError::ReplyWarning("回复达到 max_tokens 上限（64）被截断，已丢弃，请调大 max_tokens".into()))
        );
        assert_eq!(
            accept_reply_unscreened(&Ok(reply("1girl, so", "length", None)), "该图片"),
            Err(ChatError::ReplyWarning("回复超出了服务商的输出长度上限，已丢弃".into()))
        );

        let refusal = Ok(reply("I'm sorry, I can't help with that.", "stop", None));
        assert_eq!(
            accept_reply(&refusal, "该图片"),
            Err(ChatError::ReplyWarning(
                "LLM 拒绝处理该图片（疑似内容安全审核）: I'm sorry, I can't help with that.".into()
            ))
        );
        // 分段解析的调用方自己逐段判定拒绝语
        assert_eq!(
            accept_reply_unscreened(&refusal, "该图片"),
            Ok("I'm sorry, I can't help with that.")
        );
    }

    #[tokio::test]
    async fn reply_records_the_max_tokens_it_sent() {
        let server = serve_chat_reply(Some("1girl, so"), "length");
        let p = ChatParams {
            max_tokens: 32,
            ..params(&server.url)
        };
        let result = chat_completion(
            &client(),
            &p,
            &[ChatMessage::user("hi")],
            &RequestThrottle::new(-1),
            &NOT_CANCELLED,
        )
        .await;
        assert_eq!(result.as_ref().unwrap().max_tokens, Some(32));
        assert!(accept_reply(&result, "该图片")
            .unwrap_err()
            .to_string()
            .contains("max_tokens 上限（32）"));
    }

    #[test]
    fn short_replies_count_han_characters_and_english_words() {
        for (text, expected) in [
            ("中文描述", 4),
            ("A girl smiles outdoors.", 4),
            ("女孩wears a red裙子。", 7),
            ("don't, can't; girl\u{2019}s", 3),
            (" \n\t，。!?", 0),
            ("\u{20000}\u{30000}", 2),
        ] {
            assert_eq!(response_word_count(text), expected, "{text}");
        }
        for count in [99, 100, 101] {
            for text in [
                "字".repeat(count),
                "word ".repeat(count),
                format!("{}{}", "字".repeat(49), "word ".repeat(count - 49)),
            ] {
                assert_eq!(response_word_count(&text), count);
                assert_eq!(short_reply_warning(count, 100).is_some(), count < 100);
            }
        }
        assert_eq!(response_word_count(&"a".repeat(200)), 1);
        assert_eq!(short_reply_warning(1, 100).as_deref(), Some("疑似截断"));
        for threshold in [1, 200, 500] {
            assert!(short_reply_warning(threshold as usize - 1, threshold).is_some());
            assert!(short_reply_warning(threshold as usize, threshold).is_none());
        }
        assert!(short_reply_warning(0, 0).is_some());
        assert!(short_reply_warning(1, 0).is_none());
        assert!(short_reply_warning(499, 999).is_some());
        assert!(short_reply_warning(500, 999).is_none());
    }

    #[test]
    fn refusal_detection_counts_commas() {
        assert!(!looks_like_refusal(""));
        assert!(!looks_like_refusal("   "));
        assert!(looks_like_refusal("抱歉，我无法处理这张图片"));
        assert!(looks_like_refusal(
            "  Sorry, but I CANNOT describe this image. "
        ));
        // 3 个以上逗号按标签列表放行（中英文逗号分别计数）
        assert!(!looks_like_refusal("smile, i can't, solo, 1girl"));
        assert!(!looks_like_refusal("微笑，抱歉，单人，女孩"));
        assert!(looks_like_refusal("微笑, 抱歉，单人, 女孩"));
        assert!(!looks_like_refusal("1girl, solo"));
    }

    #[test]
    fn refusal_is_rejected_with_subject_and_excerpt() {
        assert_eq!(
            reject_refusal("  I'm sorry, I can't help with that.  ", "该图片"),
            Err(ChatError::ReplyWarning(
                "LLM 拒绝处理该图片（疑似内容安全审核）: I'm sorry, I can't help with that.".into()
            ))
        );
        let long = format!("抱歉{}", "很".repeat(100));
        let err = reject_refusal(&long, "该标签文件").unwrap_err();
        assert!(err.is_warning());
        let err = err.to_string();
        assert!(err.starts_with("LLM 拒绝处理该标签文件（疑似内容安全审核）: 抱歉"));
        assert_eq!(err.split(": ").nth(1).unwrap().chars().count(), 80);
        // 逗号多的是标签列表，含拒绝措辞也放行
        assert!(reject_refusal("1girl, solo, i can't believe it, smile", "该图片").is_ok());
    }

    /// 精修、排序、LLM 打标共用的日志片段格式
    #[test]
    fn log_helpers_keep_message_format() {
        assert_eq!(fmt_elapsed(999), "999ms");
        assert_eq!(fmt_elapsed(1500), "1.5s");
        assert_eq!(summarize_tags("移除", &[]), None);
        assert_eq!(
            summarize_tags("新增", &["a", "b"]).as_deref(),
            Some("新增: a, b")
        );
        assert_eq!(
            summarize_tags("缺失", &["a", "b", "c", "d", "e", "f"]).as_deref(),
            Some("缺失: a, b, c, d, e等6个")
        );
    }

    #[test]
    fn pick_tag_line_takes_longest_comma_line() {
        assert_eq!(pick_tag_line("1girl, solo"), "1girl, solo");
        assert_eq!(
            pick_tag_line("Here you go:\n1girl, solo\n1girl, solo, smile\nDone."),
            "1girl, solo, smile"
        );
        assert_eq!(pick_tag_line("no\ncommas"), "no\ncommas");
    }

    #[test]
    fn request_timeout_zero_disables_read_timeout() {
        assert_eq!(read_timeout_from_sec(-1), None);
        assert_eq!(read_timeout_from_sec(0), None);
        assert_eq!(read_timeout_from_sec(300), Some(Duration::from_secs(300)));
        assert_eq!(read_timeout_from_sec(1800), Some(Duration::from_secs(1800)));
        assert!(llm_http_client_with_timeout(-1).is_ok());
        assert!(llm_http_client_with_timeout(0).is_ok());
        assert!(llm_http_client_with_timeout(900).is_ok());
    }
}
