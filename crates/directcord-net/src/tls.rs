//! QUIC/TLS configuration.
//!
//! Every node generates an ephemeral self-signed certificate at start-up and presents it as
//! **both** server and client certificate (mutual TLS). Certificates are not validated against a
//! CA (there is none in a serverless mesh); instead:
//!
//! 1. TLS 1.3 handshake signatures *are* verified, so the remote end must own the private key of
//!    the certificate it presents.
//! 2. Each side then sends an Ed25519-signed `Hello` containing the SHA-256 fingerprint of its own
//!    certificate. The receiver compares it with the certificate observed in this TLS session
//!    (`peer_cert_fingerprint`). A man-in-the-middle terminating TLS with its own certificate cannot
//!    forge a matching signed `Hello`, so the connection is rejected.

use anyhow::{Context, Result};
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{ClientConfig, Connection, IdleTimeout, ServerConfig, TransportConfig};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;

const ALPN_DIRECTCORD: &[u8] = b"directcord/2";

/// QUIC configs plus the SHA-256 fingerprint of this node's own TLS certificate.
pub struct QuicConfigs {
    pub server: ServerConfig,
    pub client: ClientConfig,
    pub cert_fingerprint: [u8; 32],
}

pub fn fingerprint(cert: &[u8]) -> [u8; 32] {
    Sha256::digest(cert).into()
}

/// SHA-256 fingerprint of the certificate the remote end presented in this QUIC session.
pub fn peer_cert_fingerprint(conn: &Connection) -> Option<[u8; 32]> {
    let identity = conn.peer_identity()?;
    let certs = identity
        .downcast::<Vec<CertificateDer<'static>>>()
        .ok()?;
    certs.first().map(|c| fingerprint(c.as_ref()))
}

pub fn build_quic_configs() -> Result<QuicConfigs> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let algs = provider.signature_verification_algorithms;

    let certified = rcgen::generate_simple_self_signed(vec!["directcord.local".to_string()])
        .context("failed to generate self-signed cert")?;
    let cert_der = certified.cert.der().clone();
    let cert_fingerprint = fingerprint(cert_der.as_ref());
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
        certified.key_pair.serialize_der(),
    ));

    let mut server_crypto = rustls::ServerConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_client_cert_verifier(Arc::new(AnyCertWithValidSignature { algs }))
        .with_single_cert(vec![cert_der.clone()], key_der.clone_key())?;
    server_crypto.alpn_protocols = vec![ALPN_DIRECTCORD.to_vec()];

    let mut transport = TransportConfig::default();
    transport.keep_alive_interval(Some(Duration::from_secs(5)));
    transport.max_idle_timeout(Some(
        IdleTimeout::try_from(Duration::from_secs(20)).expect("valid idle timeout"),
    ));
    let transport = Arc::new(transport);

    let mut server = ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(server_crypto)?));
    server.transport_config(transport.clone());

    let mut client_crypto = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AnyCertWithValidSignature { algs }))
        .with_client_auth_cert(vec![cert_der], key_der)?;
    client_crypto.alpn_protocols = vec![ALPN_DIRECTCORD.to_vec()];

    let mut client = ClientConfig::new(Arc::new(QuicClientConfig::try_from(client_crypto)?));
    client.transport_config(transport);

    Ok(QuicConfigs {
        server,
        client,
        cert_fingerprint,
    })
}

/// Accepts any (self-signed) certificate but still verifies the TLS handshake signature,
/// proving the remote end holds the certificate's private key. Identity binding happens later
/// via the signed `Hello` fingerprint.
#[derive(Debug)]
struct AnyCertWithValidSignature {
    algs: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for AnyCertWithValidSignature {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algs)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algs)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algs.supported_schemes()
    }
}

impl ClientCertVerifier for AnyCertWithValidSignature {
    fn offer_client_auth(&self) -> bool {
        true
    }

    fn client_auth_mandatory(&self) -> bool {
        true
    }

    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algs)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algs)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algs.supported_schemes()
    }
}
