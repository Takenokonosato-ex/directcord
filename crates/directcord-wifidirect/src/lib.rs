use anyhow::Result;
use rand::distributions::Alphanumeric;
use rand::{thread_rng, Rng};

pub const SSID_PREFIX: &str = "DIRECT-DC-";

#[derive(Debug, Clone)]
pub struct SessionInfo {
    pub ssid: String,
    pub passphrase: String,
}

#[derive(Debug, Clone)]
pub struct DiscoveredRoom {
    pub ssid: String,
    pub room_name: String,
}

/// Format a room name into a Windows Wi-Fi Direct compliant SSID (`DIRECT-DC-<name>`).
pub fn format_ssid(room_name: &str) -> String {
    let clean: String = room_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(20)
        .collect();
    let suffix = if clean.is_empty() { "Room" } else { &clean };
    format!("{SSID_PREFIX}{suffix}")
}

/// Generate a random 12-character alphanumeric WPA2 passphrase.
pub fn generate_passphrase() -> String {
    thread_rng()
        .sample_iter(&Alphanumeric)
        .take(12)
        .map(char::from)
        .collect()
}

/// Active Wi-Fi Direct Legacy AP host session. Dropping this stops the AP.
pub struct WiFiDirectHost {
    pub info: SessionInfo,
    #[cfg(target_os = "windows")]
    publisher: windows::Devices::WiFiDirect::WiFiDirectAdvertisementPublisher,
}

impl WiFiDirectHost {
    /// Start a Windows Wi-Fi Direct Legacy AP so other PCs can join directly without a router.
    pub fn start(room_name: &str, passphrase: Option<String>) -> Result<Self> {
        let ssid = format_ssid(room_name);
        let pass = passphrase.unwrap_or_else(generate_passphrase);

        #[cfg(target_os = "windows")]
        {
            use anyhow::Context;
            use windows::core::HSTRING;
            use windows::Devices::WiFiDirect::{
                WiFiDirectAdvertisementListenStateDiscoverability,
                WiFiDirectAdvertisementPublisher,
            };

            let publisher = WiFiDirectAdvertisementPublisher::new()
                .context("failed to create WiFiDirectAdvertisementPublisher")?;
            let advertisement = publisher.Advertisement()?;
            advertisement.SetListenStateDiscoverability(
                WiFiDirectAdvertisementListenStateDiscoverability::Normal,
            )?;

            let legacy = advertisement.LegacySettings()?;
            legacy.SetIsEnabled(true)?;
            legacy.SetSsid(&HSTRING::from(&ssid))?;
            let credential = legacy.Passphrase()?;
            credential.SetPassword(&HSTRING::from(&pass))?;

            publisher
                .Start()
                .context("failed to start Wi-Fi Direct Legacy AP (is Wi-Fi enabled?)")?;

            tracing::info!(%ssid, "Windows Wi-Fi Direct Legacy AP started");
            Ok(Self {
                info: SessionInfo {
                    ssid,
                    passphrase: pass,
                },
                publisher,
            })
        }

        #[cfg(not(target_os = "windows"))]
        {
            anyhow::bail!(
                "Wi-Fi Direct hosting is only supported on Windows (attempted SSID: {ssid}, pass len: {}). Use --no-wifi-direct on non-Windows.",
                pass.len()
            );
        }
    }

    pub fn stop(&self) {
        #[cfg(target_os = "windows")]
        {
            let _ = self.publisher.Stop();
        }
    }
}

impl Drop for WiFiDirectHost {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Scan nearby Wi-Fi networks and filter for DirectCord Wi-Fi Direct rooms (`DIRECT-DC-*`).
pub fn scan_rooms() -> Result<Vec<DiscoveredRoom>> {
    #[cfg(target_os = "windows")]
    {
        use anyhow::Context;
        use std::process::Command;

        let output = Command::new("netsh")
            .args(["wlan", "show", "networks"])
            .output()
            .context("failed to execute `netsh wlan show networks`")?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(parse_netsh_ssids(&stdout))
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(Vec::new())
    }
}

/// Connect this Windows PC to a DirectCord Wi-Fi Direct Legacy AP by SSID and passphrase.
pub fn connect_room(ssid: &str, passphrase: &str) -> Result<()> {
    #[cfg(target_os = "windows")]
    {
        use anyhow::{anyhow, Context};
        use std::process::Command;

        let escaped_ssid = xml_escape(ssid);
        let escaped_pass = xml_escape(passphrase);
        let profile_xml = format!(
            r#"<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
    <name>{escaped_ssid}</name>
    <SSIDConfig>
        <SSID>
            <name>{escaped_ssid}</name>
        </SSID>
    </SSIDConfig>
    <connectionType>ESS</connectionType>
    <connectionMode>manual</connectionMode>
    <MSM>
        <security>
            <authEncryption>
                <authentication>WPA2PSK</authentication>
                <encryption>AES</encryption>
                <useOneX>false</useOneX>
            </authEncryption>
            <sharedKey>
                <keyType>passPhrase</keyType>
                <protected>false</protected>
                <keyMaterial>{escaped_pass}</keyMaterial>
            </sharedKey>
        </security>
    </MSM>
</WLANProfile>"#
        );

        let temp_path = std::env::temp_dir().join(format!("directcord_{}.xml", ssid));
        std::fs::write(&temp_path, profile_xml)
            .context("failed to write temporary WLAN profile")?;

        let add_status = Command::new("netsh")
            .args([
                "wlan",
                "add",
                "profile",
                &format!("filename={}", temp_path.display()),
                "user=current",
            ])
            .output()
            .context("failed to run `netsh wlan add profile`")?;

        let _ = std::fs::remove_file(&temp_path);

        if !add_status.status.success() {
            return Err(anyhow!(
                "netsh add profile failed: {}",
                String::from_utf8_lossy(&add_status.stdout)
            ));
        }

        let conn_status = Command::new("netsh")
            .args(["wlan", "connect", &format!("name={ssid}")])
            .output()
            .context("failed to run `netsh wlan connect`")?;

        if !conn_status.status.success() {
            return Err(anyhow!(
                "netsh connect failed: {}",
                String::from_utf8_lossy(&conn_status.stdout)
            ));
        }

        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (ssid, passphrase);
        anyhow::bail!("Wi-Fi Direct client connection is only supported on Windows");
    }
}

/// Parse `netsh wlan show networks` output (English and Japanese Windows compatible).
pub fn parse_netsh_ssids(stdout: &str) -> Vec<DiscoveredRoom> {
    let mut rooms = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("SSID ") {
            if let Some((_, value)) = trimmed.split_once(':') {
                let ssid = value.trim();
                if let Some(room_name) = ssid.strip_prefix(SSID_PREFIX) {
                    if !rooms.iter().any(|r: &DiscoveredRoom| r.ssid == ssid) {
                        rooms.push(DiscoveredRoom {
                            ssid: ssid.to_string(),
                            room_name: room_name.to_string(),
                        });
                    }
                }
            }
        }
    }
    rooms
}

#[cfg(target_os = "windows")]
fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_ssid_with_direct_prefix() {
        assert_eq!(format_ssid("My Room!"), "DIRECT-DC-MyRoom");
        assert_eq!(format_ssid("Dev-01"), "DIRECT-DC-Dev-01");
        assert_eq!(format_ssid("日本語"), "DIRECT-DC-Room");
    }

    #[test]
    fn parses_netsh_output_for_directcord_rooms() {
        let sample = "\
Interface name : Wi-Fi
SSID 1 : HomeRouter-5G
    Network type : Infrastructure
SSID 2 : DIRECT-DC-TestRoom
    Network type : Infrastructure
SSID 3 : DIRECT-DC-Gaming
";
        let rooms = parse_netsh_ssids(sample);
        assert_eq!(rooms.len(), 2);
        assert_eq!(rooms[0].ssid, "DIRECT-DC-TestRoom");
        assert_eq!(rooms[0].room_name, "TestRoom");
        assert_eq!(rooms[1].room_name, "Gaming");
    }
}
