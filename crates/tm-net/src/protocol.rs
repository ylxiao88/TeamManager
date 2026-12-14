//! 网络协议常量与帧编码。

use crate::NetError;
use tm_identity::hello::PROTOCOL_VERSION as IDENTITY_PROTOCOL_VERSION;

/// ALPN。改变帧格式或语义时必须变更此值。
pub const ALPN: &[u8] = b"tm/1";

/// 应用层协议版本，与 Hello 帧版本保持一致。
pub const PROTOCOL_VERSION: u16 = IDENTITY_PROTOCOL_VERSION;

/// 单帧最大字节数。防止对端发送超大帧耗尽内存。
pub const MAX_FRAME_BYTES: usize = 64 * 1024;

/// QUIC 应用层连接关闭码（`CONNECTION_CLOSE` 帧的 `error_code`）。
///
/// 这不属于长度前缀帧协议本身：它是连接拆除时携带的应用层原因码。
/// 拒绝握手的一方用它告知对方具体原因，发起方据此把「连接丢失」还原
/// 为类型化错误（见 `session::connect_to`）。
///
/// 取值与用法必须与 `session.rs` 的 `conn.close(...)` 调用点保持一致。
pub const CLOSE_OK: u8 = 0;
/// 传输层认证出的设备标识与期望不符。
pub const CLOSE_IDENTITY_MISMATCH: u8 = 1;
/// 握手首帧不是 Hello。
pub const CLOSE_UNEXPECTED_FRAME: u8 = 2;
/// 协议版本不匹配。
pub const CLOSE_VERSION_MISMATCH: u8 = 3;
/// Hello 声明的设备标识与传输层身份不符。
pub const CLOSE_HELLO_IDENTITY_MISMATCH: u8 = 4;
/// 设备未获授权。
pub const CLOSE_UNAUTHORIZED: u8 = 5;
/// 成员绑定与本地登记不一致。
pub const CLOSE_MEMBER_BINDING: u8 = 6;
/// 对端未在期限内完成握手。
pub const CLOSE_HANDSHAKE_TIMEOUT: u8 = 7;

/// 帧类型标识。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    Hello = 1,
}

impl FrameKind {
    pub fn as_u8(self) -> u8 {
        self as u8
    }

    pub fn from_u8(v: u8) -> Result<Self, NetError> {
        match v {
            1 => Ok(Self::Hello),
            other => Err(NetError::HandshakeFailed(format!("未知帧类型：{other}"))),
        }
    }
}

/// 把「帧类型 + 载荷」编码为长度前缀帧。
/// 布局：[kind: u8][len: u32 BE][payload]
pub fn encode_frame(kind: FrameKind, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(kind.as_u8());
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// 解析已读出的完整帧字节。调用方需先按长度读满。
pub fn decode_frame(bytes: &[u8]) -> Result<(FrameKind, &[u8]), NetError> {
    if bytes.len() < 5 {
        return Err(NetError::HandshakeFailed("帧过短".to_string()));
    }
    let kind = FrameKind::from_u8(bytes[0])?;
    let len = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(NetError::HandshakeFailed(format!(
            "帧长度 {len} 超过上限 {MAX_FRAME_BYTES}"
        )));
    }
    let payload = &bytes[5..];
    if payload.len() != len {
        return Err(NetError::HandshakeFailed(format!(
            "帧长度声明为 {len}，实际为 {}",
            payload.len()
        )));
    }
    Ok((kind, payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_roundtrips() {
        let bytes = encode_frame(FrameKind::Hello, b"payload");
        let (kind, payload) = decode_frame(&bytes).unwrap();
        assert_eq!(kind, FrameKind::Hello);
        assert_eq!(payload, b"payload");
    }

    #[test]
    fn rejects_unknown_frame_kind() {
        let mut bytes = encode_frame(FrameKind::Hello, b"");
        bytes[0] = 99;
        assert!(decode_frame(&bytes).is_err());
    }

    #[test]
    fn rejects_oversized_frame_declaration() {
        let mut bytes = Vec::new();
        bytes.push(FrameKind::Hello.as_u8());
        bytes.extend_from_slice(&(MAX_FRAME_BYTES as u32 + 1).to_be_bytes());
        bytes.extend_from_slice(b"x");
        assert!(
            decode_frame(&bytes).is_err(),
            "超大帧必须被拒绝，防止内存耗尽"
        );
    }

    #[test]
    fn rejects_length_mismatch() {
        let mut bytes = encode_frame(FrameKind::Hello, b"abc");
        bytes.truncate(bytes.len() - 1);
        assert!(decode_frame(&bytes).is_err());
    }

    #[test]
    fn rejects_truncated_frame() {
        assert!(decode_frame(b"\x01").is_err());
    }

    #[test]
    fn alpn_is_stable() {
        assert_eq!(ALPN, b"tm/1");
    }
}
