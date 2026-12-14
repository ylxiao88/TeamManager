use crate::Result;
use serde::{Deserialize, Serialize};
use tm_core::device::DeviceId;

pub(crate) const ALPN: &[u8] = b"teammanager/content/1";
pub(crate) const REQUEST_LIMIT: usize = 1024 * 1024;
pub(crate) const RESPONSE_LIMIT: usize = 4_500_000;

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ContentRequest {
    PeerMessages,
    PeerOperations { known: Vec<String> },
    PeerBaseline { known_revision: u64, known_receipt: u64 },
    OperationStatus { known_revision: u64, known_receipt: u64, keys: Vec<String> },
    ApplyOperation { operation: serde_json::Value },
    WithdrawOperation { operation: serde_json::Value },
    Initialize {
        copy_local_projects: bool,
    },
    Workspace {
        known_revision: Option<u64>,
    },
    Edit {
        revision: u64,
        action: String,
        payload: serde_json::Value,
    },
    UploadEdit {
        revision: u64,
        action: String,
        payload: serde_json::Value,
        request_id: String,
    },
    ImportLocalMarket {
        revision: u64,
    },
    UpdateOffer,
    UpdateChunk {
        digest: String,
        offset: u64,
    },
    UpdateOfferFor {
        platform: String,
    },
    UpdateChunkFor {
        platform: String,
        digest: String,
        offset: u64,
    },
    UpdateCacheOffer {
        platform: String,
    },
    UpdateCacheChunk {
        platform: String,
        digest: String,
        offset: u64,
    },
}

impl ContentRequest {
    pub(crate) fn permits_member_target(&self) -> bool {
        matches!(self, Self::PeerMessages | Self::PeerOperations { .. } | Self::PeerBaseline { .. })
            || self.permits_update_peer()
    }

    pub(crate) fn permits_update_peer(&self) -> bool {
        matches!(self, Self::UpdateCacheOffer { .. } | Self::UpdateCacheChunk { .. })
    }
}

pub struct ContentPeer {
    pub group_id: String,
    pub device_id: DeviceId,
    pub is_admin: bool,
    pub active_devices: Vec<DeviceId>,
}

pub trait ContentService: Send + Sync {
    fn handle(&self, peer: ContentPeer, request: ContentRequest) -> Result<Vec<u8>>;
}
