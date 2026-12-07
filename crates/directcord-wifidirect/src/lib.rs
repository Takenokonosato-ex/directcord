use anyhow::Result;
use rand::distributions::Alphanumeric;
use rand::{thread_rng, Rng};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub const SSID_PREFIX: &str = "DIRECT-DC-";
/// Prefix used for passwordless, auto-discoverable open DirectCord spaces.
pub const OPEN_SSID_PREFIX: &str = "DIRECT-DC-OPEN-";
/// App-internal WPA2 passphrase required by Windows Wi-Fi Direct Legacy AP so users never enter passwords.
pub const OPEN_PASSPHRASE: &str = "DirectCord-OpenMesh-2026";
/// Vendor-specific information element that marks a Wi-Fi Direct advertisement as a DirectCord host.
pub const DC_IE_OUI: [u8; 3] = [0xD1, 0xC0, 0x4D];
pub const DC_IE_OUI_TYPE: u8 = 0x01;
pub const DC_IE_VALUE: &[u8] = b"DirectCord";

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
    /// Signals the per-client P2P session threads to release their `WiFiDirectDevice`.
    stop: Arc<AtomicBool>,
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
            use windows::core::HSTRING;
            use windows::Devices::WiFiDirect::{
                WiFiDirectAdvertisementListenStateDiscoverability,
                WiFiDirectAdvertisementPublisher, WiFiDirectAdvertisementPublisherStatus,
                WiFiDirectConnectionListener, WiFiDirectConnectionRequestedEventArgs,
            };
            use windows::Foundation::TypedEventHandler;

            let stop = Arc::new(AtomicBool::new(false));
            let listener = WiFiDirectConnectionListener::new()
                .context("failed to create WiFiDirectConnectionListener")?;
            // Accept Wi-Fi Direct (P2P) clients. They connect through a virtual P2P adapter,
            // so their normal Wi-Fi connection stays up (unlike joining the legacy AP).
            {
                let stop = stop.clone();
                listener.ConnectionRequested(&TypedEventHandler::<
                    WiFiDirectConnectionListener,
                    WiFiDirectConnectionRequestedEventArgs,
                >::new(move |_, args| {
                    if let Some(args) = args {
                        let request = args.GetConnectionRequest()?;
                        let id = request.DeviceInformation()?.Id()?;
                        let stop = stop.clone();
                        std::thread::spawn(move || {
                            if let Err(err) = p2p::serve_client(id, stop) {
                                tracing::warn!(%err, "Wi-Fi Direct P2P client session failed");
                            }
                        });
                    }
                    Ok(())
                }))
                .context("failed to register Wi-Fi Direct connection handler")?;
            }

            let publisher = WiFiDirectAdvertisementPublisher::new()
                .context("failed to create WiFiDirectAdvertisementPublisher")?;
            let advertisement = publisher.Advertisement()?;

            // Autonomous Group Owner MUST be enabled so Windows creates a Soft AP and broadcasts 802.11 beacons.
            advertisement.SetIsAutonomousGroupOwnerEnabled(true)?;
            advertisement.SetListenStateDiscoverability(
                WiFiDirectAdvertisementListenStateDiscoverability::Intensive,
            )?;

            let legacy = advertisement.LegacySettings()?;
            if let Err(err) = p2p::attach_marker_ie(&advertisement) {
                tracing::warn!(%err, "failed to attach DirectCord information element");
            }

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
                stop,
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
        self.stop.store(true, Ordering::SeqCst);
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

/// An established Wi-Fi Direct (P2P) link to a DirectCord host.
///
/// The link uses a separate virtual Wi-Fi Direct adapter, so the PC's normal Wi-Fi stays
/// connected. Dropping it releases the connection.
pub struct P2pLink {
    pub peer_name: String,
    pub remote_ip: String,
    stop: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
}

impl P2pLink {
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
}

impl Drop for P2pLink {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// Find a nearby DirectCord host advertising over Wi-Fi Direct and connect to it as a P2P client.
/// Unlike [`connect_room`], this does not disconnect the PC from its current Wi-Fi network.
pub fn connect_p2p_host(timeout: Duration) -> Result<P2pLink> {
    #[cfg(target_os = "windows")]
    {
        use std::sync::mpsc;

        let stop = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel::<std::result::Result<(String, String), String>>();
        {
            let stop = stop.clone();
            let alive = alive.clone();
            std::thread::spawn(move || {
                p2p::run_client(tx, stop, alive);
            });
        }
        match rx.recv_timeout(timeout) {
            Ok(Ok((peer_name, remote_ip))) => Ok(P2pLink {
                peer_name,
                remote_ip,
                stop,
                alive,
            }),
            Ok(Err(err)) => {
                stop.store(true, Ordering::SeqCst);
                anyhow::bail!("{err}")
            }
            Err(_) => {
                stop.store(true, Ordering::SeqCst);
                anyhow::bail!("Wi-Fi Direct P2P connection timed out")
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = timeout;
        anyhow::bail!("Wi-Fi Direct P2P is only supported on Windows")
    }
}

/// Name of the Wi-Fi profile the PC is currently connected to (station adapter), if any.
pub fn current_wifi_profile() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        current_wifi_profile_win32()
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

/// Whether a profile/SSID belongs to a DirectCord (or any Wi-Fi Direct) network.
pub fn is_direct_profile(name: &str) -> bool {
    name.starts_with("DIRECT-")
}

/// Reconnect the PC to a previously used Wi-Fi profile (after leaving a legacy DirectCord AP).
pub fn restore_wifi(profile: &str) -> Result<()> {
    #[cfg(target_os = "windows")]
    {
        use anyhow::Context;

        if current_wifi_profile().as_deref() == Some(profile) {
            return Ok(());
        }
        let output = netsh_command()
            .args(["wlan", "connect", &format!("name={profile}")])
            .output()
            .context("failed to run `netsh wlan connect`")?;
        if !output.status.success() {
            anyhow::bail!(
                "netsh connect failed: {}",
                String::from_utf8_lossy(&output.stdout).trim()
            );
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = profile;
        Ok(())
    }
}

/// Remove the temporary WLAN profile that [`connect_room`] created, so Windows never
/// auto-connects to a DirectCord AP instead of the user's normal network.
pub fn forget_room_profile(ssid: &str) {
    #[cfg(target_os = "windows")]
    {
        if !is_direct_profile(ssid) {
            return;
        }
        let _ = netsh_command()
            .args(["wlan", "delete", "profile", &format!("name={ssid}")])
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = ssid;
    }
}

#[cfg(target_os = "windows")]
fn current_wifi_profile_win32() -> Option<String> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::NetworkManagement::WiFi::{
        wlan_interface_state_connected, wlan_intf_opcode_current_connection, WlanCloseHandle,
        WlanEnumInterfaces, WlanFreeMemory, WlanOpenHandle, WlanQueryInterface,
        WLAN_CONNECTION_ATTRIBUTES, WLAN_INTERFACE_INFO_LIST,
    };

    unsafe {
        let mut negotiated_version: u32 = 0;
        let mut handle = HANDLE::default();
        if WlanOpenHandle(2, None, &mut negotiated_version, &mut handle) != 0 {
            return None;
        }
        let mut found = None;
        let mut list_ptr: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
        if WlanEnumInterfaces(handle, None, &mut list_ptr) == 0 && !list_ptr.is_null() {
            let count = (*list_ptr).dwNumberOfItems as usize;
            let infos = std::slice::from_raw_parts((*list_ptr).InterfaceInfo.as_ptr(), count);
            for info in infos {
                if info.isState != wlan_interface_state_connected {
                    continue;
                }
                let mut size: u32 = 0;
                let mut data: *mut c_void = std::ptr::null_mut();
                if WlanQueryInterface(
                    handle,
                    &info.InterfaceGuid,
                    wlan_intf_opcode_current_connection,
                    None,
                    &mut size,
                    &mut data,
                    None,
                ) == 0
                    && !data.is_null()
                {
                    let attrs = &*(data as *const WLAN_CONNECTION_ATTRIBUTES);
                    let raw = &attrs.strProfileName;
                    let len = raw.iter().position(|c| *c == 0).unwrap_or(raw.len());
                    let name = String::from_utf16_lossy(&raw[..len]);
                    WlanFreeMemory(data as *const c_void);
                    if !name.is_empty() {
                        found = Some(name);
                        break;
                    }
                }
            }
            WlanFreeMemory(list_ptr as *const c_void);
        }
        let _ = WlanCloseHandle(handle, None);
        found
    }
}

#[cfg(target_os = "windows")]
mod p2p {
    use super::*;
    use std::sync::mpsc::Sender;
    use windows::core::{Interface, HSTRING};
    use windows::Devices::Enumeration::{
        DeviceInformation, DeviceInformationCustomPairing, DeviceInformationPairing,
        DevicePairingKinds, DevicePairingProtectionLevel, DevicePairingRequestedEventArgs,
        DevicePairingResultStatus, IDevicePairingSettings,
    };
    use windows::Devices::WiFiDirect::{
        WiFiDirectAdvertisement, WiFiDirectConnectionParameters, WiFiDirectConnectionStatus,
        WiFiDirectDevice, WiFiDirectDeviceSelectorType, WiFiDirectInformationElement,
    };
    use windows::Foundation::Collections::IIterable;
    use windows::Foundation::TypedEventHandler;
    use windows::Security::Cryptography::CryptographicBuffer;

    const IE_PROPERTY: &str = "System.Devices.WiFiDirect.InformationElements";

    fn marker_ie() -> windows::core::Result<WiFiDirectInformationElement> {
        let ie = WiFiDirectInformationElement::new()?;
        ie.SetOui(&CryptographicBuffer::CreateFromByteArray(&DC_IE_OUI)?)?;
        ie.SetOuiType(DC_IE_OUI_TYPE)?;
        ie.SetValue(&CryptographicBuffer::CreateFromByteArray(DC_IE_VALUE)?)?;
        Ok(ie)
    }

    pub(super) fn attach_marker_ie(adv: &WiFiDirectAdvertisement) -> windows::core::Result<()> {
        let ie = marker_ie()?;
        match adv.InformationElements() {
            Ok(list) => list.Append(&ie),
            Err(_) => {
                // No list yet: build one from a raw vendor-specific IE (0xDD).
                let mut raw = vec![0xDD, (DC_IE_OUI.len() + 1 + DC_IE_VALUE.len()) as u8];
                raw.extend_from_slice(&DC_IE_OUI);
                raw.push(DC_IE_OUI_TYPE);
                raw.extend_from_slice(DC_IE_VALUE);
                let list = WiFiDirectInformationElement::CreateFromBuffer(
                    &CryptographicBuffer::CreateFromByteArray(&raw)?,
                )?;
                adv.SetInformationElements(&list)
            }
        }
    }

    fn has_marker_ie(info: &DeviceInformation) -> bool {
        let Ok(list) = WiFiDirectInformationElement::CreateFromDeviceInformation(info) else {
            return false;
        };
        let Ok(oui) = CryptographicBuffer::CreateFromByteArray(&DC_IE_OUI) else {
            return false;
        };
        let size = list.Size().unwrap_or(0);
        (0..size).any(|i| {
            list.GetAt(i)
                .ok()
                .and_then(|ie| {
                    let oui_ok = CryptographicBuffer::Compare(&ie.Oui().ok()?, &oui).ok()?;
                    Some(oui_ok && ie.OuiType().ok()? == DC_IE_OUI_TYPE)
                })
                .unwrap_or(false)
        })
    }

    fn connection_params(group_owner_intent: i16) -> windows::core::Result<WiFiDirectConnectionParameters> {
        let params = WiFiDirectConnectionParameters::new()?;
        params.SetGroupOwnerIntent(group_owner_intent)?;
        Ok(params)
    }

    /// Pair (once) with a Wi-Fi Direct device without any user prompt (ConfirmOnly + auto-accept).
    fn ensure_paired(
        pairing: &DeviceInformationPairing,
        params: &WiFiDirectConnectionParameters,
    ) -> windows::core::Result<bool> {
        if pairing.IsPaired()? {
            return Ok(true);
        }
        let custom = pairing.Custom()?;
        let token = custom.PairingRequested(&TypedEventHandler::<
            DeviceInformationCustomPairing,
            DevicePairingRequestedEventArgs,
        >::new(|_, args| {
            if let Some(args) = args {
                args.Accept()?;
            }
            Ok(())
        }))?;
        let settings: IDevicePairingSettings = params.cast()?;
        let result = custom
            .PairWithProtectionLevelAndSettingsAsync(
                DevicePairingKinds::ConfirmOnly,
                DevicePairingProtectionLevel::Default,
                &settings,
            )
            .and_then(|op| op.get());
        let _ = custom.RemovePairingRequested(token);
        let status = result?.Status()?;
        Ok(status == DevicePairingResultStatus::Paired
            || status == DevicePairingResultStatus::AlreadyPaired)
    }

    fn hold_until_disconnected(device: &WiFiDirectDevice, stop: &AtomicBool) {
        while !stop.load(Ordering::SeqCst) {
            match device.ConnectionStatus() {
                Ok(WiFiDirectConnectionStatus::Disconnected) | Err(_) => break,
                _ => std::thread::sleep(Duration::from_millis(800)),
            }
        }
        let _ = device.Close();
    }

    /// Host side: complete the connection of a P2P client that knocked on our listener.
    pub(super) fn serve_client(id: HSTRING, stop: Arc<AtomicBool>) -> Result<()> {
        let info = DeviceInformation::CreateFromIdAsync(&id)?.get()?;
        let params = connection_params(15)?;
        if let Ok(pairing) = info.Pairing() {
            if !ensure_paired(&pairing, &params).unwrap_or(false) {
                tracing::warn!("Wi-Fi Direct pairing with incoming client was not confirmed");
            }
        }
        let device = WiFiDirectDevice::FromIdAsync2(&id, &params)?.get()?;
        tracing::info!(device = %info.Name().unwrap_or_default(), "Wi-Fi Direct P2P client connected");
        hold_until_disconnected(&device, &stop);
        Ok(())
    }

    fn connect_once() -> Result<(WiFiDirectDevice, String, String)> {
        let selector = WiFiDirectDevice::GetDeviceSelector2(
            WiFiDirectDeviceSelectorType::AssociationEndpoint,
        )?;
        let props: IIterable<HSTRING> = vec![HSTRING::from(IE_PROPERTY)].try_into()?;
        let devices =
            DeviceInformation::FindAllAsyncAqsFilterAndAdditionalProperties(&selector, &props)?
                .get()?;
        let mut last_err = anyhow::anyhow!("no DirectCord host found over Wi-Fi Direct");
        for i in 0..devices.Size()? {
            let info = devices.GetAt(i)?;
            if !has_marker_ie(&info) {
                continue;
            }
            let name = info.Name().map(|n| n.to_string()).unwrap_or_default();
            let attempt = (|| -> Result<(WiFiDirectDevice, String)> {
                let params = connection_params(0)?;
                if !ensure_paired(&info.Pairing()?, &params)? {
                    anyhow::bail!("pairing with {name} was rejected");
                }
                let device = WiFiDirectDevice::FromIdAsync2(&info.Id()?, &params)?.get()?;
                let pairs = device.GetConnectionEndpointPairs()?;
                if pairs.Size()? == 0 {
                    anyhow::bail!("no IP endpoint for {name}");
                }
                let ip = pairs.GetAt(0)?.RemoteHostName()?.DisplayName()?.to_string();
                Ok((device, ip))
            })();
            match attempt {
                Ok((device, ip)) => return Ok((device, name, ip)),
                Err(err) => last_err = err,
            }
        }
        Err(last_err)
    }

    /// Client side worker thread: discover, pair, connect, then keep the link alive.
    pub(super) fn run_client(
        tx: Sender<std::result::Result<(String, String), String>>,
        stop: Arc<AtomicBool>,
        alive: Arc<AtomicBool>,
    ) {
        match connect_once() {
            Ok((device, name, ip)) => {
                alive.store(true, Ordering::SeqCst);
                if tx.send(Ok((name, ip))).is_err() {
                    // The caller gave up (timeout); release the link.
                    stop.store(true, Ordering::SeqCst);
                }
                hold_until_disconnected(&device, &stop);
                alive.store(false, Ordering::SeqCst);
            }
            Err(err) => {
                let _ = tx.send(Err(format!("{err:#}")));
            }
        }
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

        trigger_active_wlan_scan();

        let output = netsh_command()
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

        trigger_active_wlan_scan();

        let output = netsh_command()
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

        let add_status = netsh_command()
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

        let conn_status = netsh_command()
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

/// `netsh` without flashing a console window from the GUI app.
#[cfg(target_os = "windows")]
fn netsh_command() -> std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = std::process::Command::new("netsh");
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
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
