//! Execute only the bundled, versioned workspace rules; request values are never executable code.
use boa_engine::{
    Context, JsNativeError, JsString, JsValue, NativeFunction, Source, js_string,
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
    let (reply, result) = std::sync::mpsc::channel();
    dispatch((text, reply))?;
    result.recv().map_err(|_| DomainError::Storage("工作台规则执行失败，数据未提交".into()))?
}

type Job = (String, std::sync::mpsc::Sender<Result<Value, DomainError>>);

// A worker handles exactly one request. Its Boa heap, globals and GC never
// survive into another edit. Only the next empty engine is prepared ahead.
fn start_rules(initial: Option<Job>) -> std::io::Result<std::sync::mpsc::SyncSender<Job>> {
    // A zero-capacity handoff cannot succeed after an idle timeout.
    let (sender, receiver) = std::sync::mpsc::sync_channel(0);
    std::thread::Builder::new()
        .name("workspace-rules".into())
        .stack_size(8 * 1024 * 1024)
        .spawn(move || {
            let context = init_context();
            let job = initial.or_else(|| receiver.recv_timeout(std::time::Duration::from_secs(15)).ok());
            if let Some((text, reply)) = job {
                let output = context.and_then(|mut ctx| evaluate_inner(&mut ctx, &text));
                let _ = reply.send(output);
            }
        })?;
    Ok(sender)
}

fn dispatch(job: Job) -> Result<(), DomainError> {
    use std::sync::{Mutex, mpsc};
    static NEXT: Mutex<Option<mpsc::SyncSender<Job>>> = Mutex::new(None);
    let mut next = NEXT.lock().unwrap_or_else(|e| e.into_inner());
    let pending = match next.take() {
        Some(sender) => sender.send(job).err().map(|err| err.0),
        None => Some(job),
    };
    if let Some(job) = pending {
        start_rules(Some(job))
            .map_err(|e| DomainError::Storage(format!("启动规则线程失败：{e}")))?;
    }
    *next = start_rules(None).ok();
    Ok(())
}
fn init_context() -> Result<Context, DomainError> {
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

    Ok(context)
}

fn evaluate_inner(context: &mut Context, text: &str) -> Result<Value, DomainError> {
    let error = |message: String| DomainError::ConstraintViolation(message);
    let function = context.global_object().get(js_string!("workspaceEngine"), context)
        .map_err(|e| error(e.to_string()))?;
    let output = function.as_callable()
        .ok_or_else(|| error("工作台规则入口无效".into()))?
        .call(&JsValue::undefined(), &[JsString::from(text).into()], context)
        .map_err(|e| error(format!("工作台校验失败：{e}")))?;
    let output = output
        .as_string()
        .ok_or_else(|| error("工作台规则未返回有效结果".into()))?
        .to_std_string_escaped();
    let mut output: Value = serde_json::from_str(&output).map_err(|e| error(e.to_string()))?;
    if output["ok"] != true {
        return Err(error(
            output["error"]
                .as_str()
                .unwrap_or("工作台校验失败")
                .to_owned(),
        ));
    }
    Ok(output["result"].take())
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
    fn concurrent_rules_do_not_mix_inputs_across_fresh_contexts() {
        let jobs: Vec<_> = (0..4).map(|client| std::thread::spawn(move || {
            for edit in 0..18 {
                let code = format!("C{client}-{edit}");
                let result = evaluate(json!({
                    "kind":"mutate","data":{"people":[],"projects":[],"tasks":[],"procurements":[]},
                    "revision":0,"action":"save_project",
                    "payload":{"name":code,"code":code,"description":"","ownerId":"","memberIds":[],
                        "status":"active","priority":"medium","startDate":"","dueDate":"","budget":0},
                    "actor":"本机","at":"2026-10-27T00:00:00Z"
                })).unwrap();
                assert_eq!(result["data"]["projects"][0]["code"],code);
                assert_eq!(result["data"]["projects"].as_array().unwrap().len(),1);
            }
        })).collect();
        for job in jobs { job.join().unwrap(); }
    }

    #[test]
    fn bundled_rules_run_natively_and_never_evaluate_payload_strings() {
        let empty = json!({"people":[],"projects":[],"tasks":[],"procurements":[]});
        let result=evaluate(json!({"kind":"mutate","data":empty,"revision":0,"action":"save_project","payload":{"name":"project; throw new Error('injection')","code":"NATIVE","description":"","ownerId":"","memberIds":[],"status":"active","priority":"medium","startDate":"","dueDate":"","budget":0},"actor":"本机","at":"2026-10-27T00:00:00Z"})).unwrap();
        assert_eq!(result["data"]["projects"][0]["code"], "NATIVE");
        assert!(evaluate(json!({"kind":"mutate","data":empty,"revision":0,"action":"save_task","payload":{},"actor":"本机","at":"2026-10-27T00:00:00Z"})).is_err());
    }
}
