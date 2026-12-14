//! Loopback transport acceptance with synthetic data, no credentials or external sockets.
use iroh::{
    Endpoint,
    endpoint::{RelayMode, presets},
};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tm_core::device::DeviceId;
use tm_workgroup::nas_tunnel::{ALPN, Inbox, forward, serve_https};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
};

async fn endpoint() -> Endpoint {
    Endpoint::builder(presets::Minimal)
        .alpns(vec![ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .bind_addr("127.0.0.1:0")
        .unwrap()
        .bind()
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nas_quic_32_mib_roundtrip() {
    tokio::time::timeout(Duration::from_secs(90), async {
        let client = endpoint().await;
        let nas = endpoint().await;
        let pin = DeviceId::from_bytes(*nas.id().as_bytes());
        let target: SocketAddr = *nas.addr().ip_addrs().next().unwrap();
        let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = backend.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let conn = nas.accept().await.unwrap().await.unwrap();
            serve_https(conn, address, Arc::new(Semaphore::new(2))).await;
        });
        let echo = tokio::spawn(async move {
            let (mut socket, _) = backend.accept().await.unwrap();
            let (mut reader, mut writer) = socket.split();
            let bytes = tokio::io::copy(&mut reader, &mut writer).await.unwrap();
            writer.shutdown().await.unwrap();
            bytes
        });
        let tunnel = forward(
            client.clone(),
            pin,
            vec![target],
            Arc::new(Inbox::default()),
        )
        .await
        .unwrap();
        let mut socket = TcpStream::connect(tunnel.addr()).await.unwrap();
        let (mut read, mut write) = socket.split();
        const SIZE: usize = 64 * 1024;
        let block = |i: u32| {
            let mut data = vec![0; SIZE];
            for (n, bytes) in data.chunks_exact_mut(4).enumerate() {
                bytes.copy_from_slice(&(i * (SIZE as u32 / 4) + n as u32).to_le_bytes());
            }
            data
        };
        let send = async {
            for i in 0..512 {
                write.write_all(&block(i)).await.unwrap();
            }
            write.shutdown().await.unwrap();
        };
        let receive = async {
            let mut data = vec![0; SIZE];
            for i in 0..512 {
                read.read_exact(&mut data).await.unwrap();
                assert!(data == block(i), "corrupted block {i}");
            }
            assert_eq!(read.read(&mut data).await.unwrap(), 0);
        };
        tokio::join!(send, receive);
        assert_eq!(echo.await.unwrap(), 32 * 1024 * 1024);
        drop(tunnel);
        server.await.unwrap();
        client.close().await;
    })
    .await
    .unwrap();
}
