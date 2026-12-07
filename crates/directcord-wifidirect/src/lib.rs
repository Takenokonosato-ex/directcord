use anyhow::Result;
use rand::distributions::Alphanumeric;
use rand::{thread_rng, Rng};

pub const SSID_PREFIX: &str = "DIRECT-DC-";
/// Prefix used for passwordless, auto-discoverable open DirectCord spaces.
pub const OPEN_SSID_PREFIX: &str = "DIRECT-DC-OPEN-";
/// App-internal WPA2 passphrase required by Windows Wi-Fi Direct Legacy AP so users never enter passwords.
pub const OPEN_PASSPHRASE: &str = "DirectCord-OpenMesh-2026";

#[derive(Debug, Clone)]
pub struct SessionInfo {
    pub ssid: String,
    pub passphrase: String,
    pub status: String,
}

#[derive(Debug, Clone)]
pub struct DiscoveredRoom {
    pub ssid: String,
    pub room_name: String,
    pub is_open: bool,
}

/// Result of passwordless zero-config auto-connect.
pub enum AutoConnectOutcome {
    /// Found an existing open DirectCord host nearby and connected to it.
    Joined { ssid: String },
    /// No open host found nearby; started hosting an open space automatically.
    Hosting(WiFiDirectHost),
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

/// Format an open (passwordless) DirectCord SSID (`DIRECT-DC-OPEN-<tag>`).
pub fn format_open_ssid(tag: &str) -> String {
    let clean: String = tag
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect();
    let suffix = if clean.is_empty() { "Main" } else { &clean };
    format!("{OPEN_SSID_PREFIX}{suffix}")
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
    #[cfg(target_os = "windows")]
    _listener: windows::Devices::WiFiDirect::WiFiDirectConnectionListener,
}

impl WiFiDirectHost {
    /// Start an open (passwordless) Wi-Fi Direct space so nearby DirectCord apps join unconditionally.
    pub fn start_open(tag: &str) -> Result<Self> {
        let ssid = format_open_ssid(tag);
        Self::start_with_ssid(ssid, OPEN_PASSPHRASE.to_string())
    }

    /// Start a Windows Wi-Fi Direct Legacy AP (Autonomous Group Owner) so other PCs can join directly.
    pub fn start(room_name: &str, passphrase: Option<String>) -> Result<Self> {
        let ssid = format_ssid(room_name);
        let pass = passphrase.unwrap_or_else(generate_passphrase);
        Self::start_with_ssid(ssid, pass)
    }

    fn start_with_ssid(ssid: String, pass: String) -> Result<Self> {
        #[cfg(target_os = "windows")]
        {
            use anyhow::Context;
            use std::time::Duration;
            use windows::core::HSTRING;
            use windows::Devices::WiFiDirect::{
                WiFiDirectAdvertisementListenStateDiscoverability,
                WiFiDirectAdvertisementPublisher, WiFiDirectAdvertisementPublisherStatus,
                WiFiDirectConnectionListener,
            };

            let listener = WiFiDirectConnectionListener::new()
                .context("failed to create WiFiDirectConnectionListener")?;

            let publisher = WiFiDirectAdvertisementPublisher::new()
                .context("failed to create WiFiDirectAdvertisementPublisher")?;
            let advertisement = publisher.Advertisement()?;

            // Autonomous Group Owner MUST be enabled so Windows creates a Soft AP and broadcasts 802.11 beacons.
            advertisement.SetIsAutonomousGroupOwnerEnabled(true)?;
            advertisement.SetListenStateDiscoverability(
                WiFiDirectAdvertisementListenStateDiscoverability::Intensive,
            )?;

            let legacy = advertisement.LegacySettings()?;
            legacy.SetIsEnabled(true)?;
            legacy.SetSsid(&HSTRING::from(&ssid))?;
            let credential = legacy.Passphrase()?;
            credential.SetPassword(&HSTRING::from(&pass))?;

            publisher
                .Start()
                .context("failed to start Wi-Fi Direct Legacy AP (is Wi-Fi enabled?)")?;

            let mut status_str = "Unknown".to_string();
            for _ in 0..10 {
                std::thread::sleep(Duration::from_millis(200));
                if let Ok(st) = publisher.Status() {
                    status_str = format!("{st:?}");
                    if st == WiFiDirectAdvertisementPublisherStatus::Started
                        || st == WiFiDirectAdvertisementPublisherStatus::Aborted
                    {
                        break;
                    }
                }
            }

            if status_str.contains("Aborted") {
                anyhow::bail!(
                    "Wi-Fi Direct Legacy AP aborted by Windows (status: {status_str}). \
                     Ensure Wi-Fi is turned ON and not restricted by Mobile Hotspot or adapter settings."
                );
            }

            tracing::info!(%ssid, %status_str, "Windows Wi-Fi Direct Legacy AP active");
            Ok(Self {
                info: SessionInfo {
                    ssid,
                    passphrase: pass,
                    status: status_str,
                },
                publisher,
                _listener: listener,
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

/// Zero-config passwordless connection:
/// Scans for any open DirectCord space (`DIRECT-DC-OPEN-*`).
/// If one exists, joins it automatically; otherwise starts hosting one.
pub fn auto_join_or_host(local_tag: &str) -> Result<AutoConnectOutcome> {
    let rooms = scan_rooms()?;
    if let Some(open_room) = rooms.into_iter().find(|r| r.is_open) {
        connect_open_room(&open_room.ssid)?;
        return Ok(AutoConnectOutcome::Joined {
            ssid: open_room.ssid,
        });
    }
    let host = WiFiDirectHost::start_open(local_tag)?;
    Ok(AutoConnectOutcome::Hosting(host))
}

/// Connect to an open DirectCord room using the built-in open mesh passphrase.
pub fn connect_open_room(ssid: &str) -> Result<()> {
    connect_room(ssid, OPEN_PASSPHRASE)
}

/// Trigger an active hardware Wi-Fi scan on Windows so `netsh` doesn't return stale cached networks.
#[cfg(target_os = "windows")]
fn trigger_active_wlan_scan() {
    use std::ffi::c_void;
    use std::time::Duration;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::NetworkManagement::WiFi::{
        WlanCloseHandle, WlanEnumInterfaces, WlanFreeMemory, WlanOpenHandle, WlanScan,
        WLAN_INTERFACE_INFO_LIST,
    };

    unsafe {
        let mut negotiated_version: u32 = 0;
        let mut handle = HANDLE::default();
        if WlanOpenHandle(2, None, &mut negotiated_version, &mut handle) != 0 {
            return;
        }

        let mut list_ptr: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
        if WlanEnumInterfaces(handle, None, &mut list_ptr) == 0 && !list_ptr.is_null() {
            let count = (*list_ptr).dwNumberOfItems as usize;
            let infos = std::slice::from_raw_parts((*list_ptr).InterfaceInfo.as_ptr(), count);
            for info in infos {
                let _ = WlanScan(handle, &info.InterfaceGuid, None, None, None);
            }
            WlanFreeMemory(list_ptr as *const c_void);
            std::thread::sleep(Duration::from_millis(2500));
        }

        let _ = WlanCloseHandle(handle, None);
    }
}

/// Scan nearby Wi-Fi networks and filter for DirectCord Wi-Fi Direct rooms (`DIRECT-DC-*`).
pub fn scan_rooms() -> Result<Vec<DiscoveredRoom>> {
    #[cfg(target_os = "windows")]
    {
        use anyhow::Context;
        use std::process::Command;

        trigger_active_wlan_scan();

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

/// Return all visible Wi-Fi SSIDs (for troubleshooting).
pub fn scan_all_ssids() -> Result<Vec<String>> {
    #[cfg(target_os = "windows")]
    {
        use anyhow::Context;
        use std::process::Command;

        trigger_active_wlan_scan();

        let output = Command::new("netsh")
            .args(["wlan", "show", "networks"])
            .output()
            .context("failed to execute `netsh wlan show networks`")?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(parse_all_netsh_ssids(&stdout))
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
    for ssid in parse_all_netsh_ssids(stdout) {
        if let Some(open_name) = ssid.strip_prefix(OPEN_SSID_PREFIX) {
            rooms.push(DiscoveredRoom {
                ssid: ssid.clone(),
                room_name: open_name.to_string(),
                is_open: true,
            });
        } else if let Some(room_name) = ssid.strip_prefix(SSID_PREFIX) {
            rooms.push(DiscoveredRoom {
                ssid: ssid.clone(),
                room_name: room_name.to_string(),
                is_open: false,
            });
        }
    }
    rooms
}

pub fn parse_all_netsh_ssids(stdout: &str) -> Vec<String> {
    let mut ssids = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("SSID ") {
            if let Some((_, value)) = trimmed.split_once(':') {
                let ssid = value.trim();
                if !ssid.is_empty() && !ssids.iter().any(|s| s == ssid) {
                    ssids.push(ssid.to_string());
                }
            }
        }
    }
    ssids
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
        assert_eq!(format_open_ssid("98b5ce89"), "DIRECT-DC-OPEN-98b5ce89");
    }

    #[test]
    fn parses_open_and_private_rooms() {
        let sample = "\
Interface name : Wi-Fi
SSID 1 : HomeRouter-5G
SSID 2 : DIRECT-DC-OPEN-98b5ce89
SSID 3 : DIRECT-DC-TestRoom
";
        let rooms = parse_netsh_ssids(sample);
        assert_eq!(rooms.len(), 2);
        assert!(rooms[0].is_open);
        assert_eq!(rooms[0].room_name, "98b5ce89");
        assert!(!rooms[1].is_open);
        assert_eq!(rooms[1].room_name, "TestRoom");
    }
}
