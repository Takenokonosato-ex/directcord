# DirectCord

Windows PC同士でインターネットやルーターを介さずに、**Wi-Fi Direct + QUIC** で通信するRust製P2Pチャットアプリです。

詳細な仕様は [docs/SPEC.md](docs/SPEC.md) を参照してください。

## 現在のステータス: Milestone 1（通信基盤＆疎通テストCLI）

- `directcord-protocol`: Ed25519署名付きワイヤープロトコル（全体ブロードキャスト / グループ / 1対1 DM）
- `directcord-net`: QUIC (`quinn`) P2Pノード + UDPブロードキャスト自動ピア発見
- `directcord-wifidirect`: Windows WinRT Wi-Fi Direct Legacy APホスト＆周辺スキャン/接続
- `directcord-cli-test`: 2台のWindows PCで即座に疎通テストを行うためのCLIツール

## Milestone 1 実機テスト手順（Windows PC 2台）

GitHub ActionsのArtifactsから `directcord-test.exe` をダウンロードするか、Windows上で `cargo build --release -p directcord-cli-test` を実行します。

### 1. ホストPC（PC-A）でルームを立てる
```powershell
.\directcord-test.exe host --name Alice --room MyRoom
```
画面に表示される **SSID**（例: `DIRECT-DC-MyRoom`）と **Passphrase** を確認します。

### 2. 参加PC（PC-B）で周囲をスキャンして参加する
```powershell
.\directcord-test.exe scan
.\directcord-test.exe join --name Bob --ssid DIRECT-DC-MyRoom --pass <表示されたPassphrase>
```
※Windowsファイアウォールの許可ダイアログが出た場合は「プライベートネットワーク」を許可してください。

### 3. チャットコマンドで動作確認
接続が完了すると自動でピアが発見されます。プロンプトで以下を試してください：
- そのまま文字を入力してEnter → **全体ブロードキャスト**
- `/peers` → 接続中のピア一覧とID確認
- `/dm <IDの先頭数文字> こんにちは` → **1対1 DM**
- `/group create dev` → **グループチャット作成**
- `/group send <group_id> グループメッセージ` → **グループ送信**

### （補足）1台のPC内でのローカル疎通テスト
Wi-Fi Directを使わずにローカルループバックでテストすることも可能です：
```powershell
# ターミナル1
.\directcord-test.exe host --name Alice --room Local --no-wifi-direct --port 45679
# ターミナル2
.\directcord-test.exe join --name Bob --no-wifi-direct --port 45680 --connect 127.0.0.1:45679
```
