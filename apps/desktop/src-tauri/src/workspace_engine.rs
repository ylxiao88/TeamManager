//! Execute only the bundled, versioned workspace rules; request values are never executable code.
use boa_engine::{
    Context, JsNativeError, JsString, JsValue, NativeFunction, Source, js_string, property::Attribute,
};
use serde_json::Value;
use tm_core::error::DomainError;

fn uuid(_: &JsValue, _: &[JsValue], _: &mut Context) -> boa_engine::JsResult<JsValue> {
    Ok(JsString::from(tm_core::ids::ProjectId::new().to_string().as_str()).into())
}
fn utf8_length(_: &JsValue, args: &[JsValue], _: &mut Context) -> boa_engine::JsResult<JsValue> {
    let text = args
        .first()
        .and_then(JsValue::as_string)
        .ok_or_else(|| JsNativeError::typ().with_message("UTF-8 length requires a string"))?;
    Ok(JsValue::from(text.to_std_string_lossy().len() as f64))
}
fn sync_uuid(_: &JsValue, args: &[JsValue], _: &mut Context) -> boa_engine::JsResult<JsValue> {
    use sha2::{Digest, Sha256};
    let seed = args.first().and_then(JsValue::as_string)
        .ok_or_else(|| JsNativeError::typ().with_message("Sync UUID requires a seed"))?;
    let hash = Sha256::digest(seed.to_std_string_lossy().as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash[..16]);
    bytes[6] = (bytes[6] & 15) | 0x80;
    bytes[8] = (bytes[8] & 63) | 0x80;
    let id = format!("{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}", bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7], bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]);
    Ok(JsString::from(id.as_str()).into())
}
pub fn evaluate(input: Value) -> Result<Value, DomainError> {
    let error = |message: String| DomainError::ConstraintViolation(message);
    let limit = if matches!(input["kind"].as_str(), Some("prepare_sync" | "apply_sync")) { 5_200_000 } else { 4_500_000 };
    let text = serde_json::to_string(&input).map_err(|e| error(e.to_string()))?;
    if text.len() > limit {
        return Err(error("工作台请求超过容量，未修改数据".into()));
    }
    std::thread::Builder::new()
        .name("workspace-rules".into())
        .stack_size(8 * 1024 * 1024)
        .spawn(move || evaluate_inner(text))
        .map_err(|e| DomainError::Storage(format!("启动规则线程失败：{e}")))?
        .join()
        .map_err(|_| DomainError::Storage("工作台规则执行失败，数据未提交".into()))?
}
fn evaluate_inner(text: String) -> Result<Value, DomainError> {
    let error = |message: String| DomainError::ConstraintViolation(message);
    let mut context = Context::default();
    context
        .runtime_limits_mut()
        .set_loop_iteration_limit(50_000_000);
    context.runtime_limits_mut().set_recursion_limit(512);
    context
        .register_global_builtin_callable(
            js_string!("nativeUuid"),
            0,
            NativeFunction::from_fn_ptr(uuid),
        )
        .map_err(|e| error(e.to_string()))?;
    context
        .register_global_builtin_callable(js_string!("nativeSyncUuid"), 1, NativeFunction::from_fn_ptr(sync_uuid))
        .map_err(|e| error(e.to_string()))?;
    context
        .register_global_builtin_callable(
            js_string!("nativeUtf8Length"),
            1,
            NativeFunction::from_fn_ptr(utf8_length),
        )
        .map_err(|e| error(e.to_string()))?;
    context
        .eval(Source::from_bytes(include_str!(concat!(
            env!("OUT_DIR"),
            "/workspace-engine.js"
        ))))
        .map_err(|e| error(format!("工作台规则初始化失败：{e}")))?;

    context
        .register_global_property(
            js_string!("__request"),
            JsString::from(text.as_str()),
            Attribute::all(),
        )
        .map_err(|e| error(e.to_string()))?;
    let output = context
        .eval(Source::from_bytes("workspaceEngine(__request)"))
        .map_err(|e| error(format!("工作台校验失败：{e}")))?;
    let output = output
        .as_string()
        .ok_or_else(|| error("工作台规则未返回有效结果".into()))?
        .to_std_string_escaped();
    let output: Value = serde_json::from_str(&output).map_err(|e| error(e.to_string()))?;
    if output["ok"] != true {
        return Err(error(
            output["error"]
                .as_str()
                .unwrap_or("工作台校验失败")
                .to_owned(),
        ));
    }
    context
        .register_global_property(
            js_string!("__request"),
            JsValue::undefined(),
            Attribute::all(),
        )
        .map_err(|e| error(e.to_string()))?;
    Ok(output["result"].clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn native_byte_length_matches_text_encoder_for_unicode() {
        let mut context = Context::default();
        let cases = [("plain", 5), ("é中文", 8), ("a🧪", 5)];
        for (text, bytes) in cases {
            let arg = JsValue::from(js_string!(text));
            let length = utf8_length(&JsValue::undefined(), &[arg], &mut context).unwrap();
            assert_eq!(length.as_number(), Some(bytes as f64));
        }
    }
    #[test]
    fn bundled_rules_run_natively_and_never_evaluate_payload_strings() {
        let empty = json!({"people":[],"projects":[],"tasks":[],"procurements":[]});
        let result=evaluate(json!({"kind":"mutate","data":empty,"revision":0,"action":"save_project","payload":{"name":"project; throw new Error('injection')","code":"NATIVE","description":"","ownerId":"","memberIds":[],"status":"active","priority":"medium","startDate":"","dueDate":"","budget":0},"actor":"本机","at":"2026-10-27T00:00:00Z"})).unwrap();
        assert_eq!(result["data"]["projects"][0]["code"], "NATIVE");
        assert!(evaluate(json!({"kind":"mutate","data":empty,"revision":0,"action":"save_task","payload":{},"actor":"本机","at":"2026-10-27T00:00:00Z"})).is_err());
    }
}
