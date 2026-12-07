# DirectCord 仕様書 (Specification)

Windows PC同士でインターネット・ルーターを介さず、**Wi-Fi Direct + QUIC** で通信するDiscord風のモダンなP2Pチャットアプリケーション。

## 1. 全体アーキテクチャ

### 1.1 物理層・ネットワークトポロジー
WindowsのWi-Fi Directは1枚のNICあたりスター型（1対N）のグループ構成をとるため、Discordの「サーバー」概念と対応づける。

- **ルームホスト（Group Owner / Legacy AP）**:
  - Windows WinRT `WiFiDirectAdvertisementPublisher` (`LegacySettings`) によりソフトAPを起動する。
  - SSID規約: `DIRECT-DC-<RoomName>`
  - パスフレーズ: ランダム生成またはユーザー指定（8〜63文字）
- **ルーム参加者（Client）**:
  - 周囲の `DIRECT-DC-*` ネットワークをスキャンして接続。
  - Wi-Fi Directサブネット（例: `192.168.137.0/24`）に参加後、UDPブロードキャスト（ポート `45678`）でサブネット内の全ピアを自動発見する。
- **アプリ層トランスポート**:
  - **QUIC (`quinn` + `rustls`)** を採用（デフォルトポート `45679`）。
  - TLS 1.3による通信路暗号化に加え、1接続内で複数ストリームを多重化できるため、将来の大容量ファイル転送やボイスチャット（QUIC Datagram）とテキストチャットが干渉しない。

### 1.2 認証・アイデンティティ
- サーバーレス・アカウント登録不要。
- 各PCが初回起動時に **Ed25519鍵ペア** を生成し、公開鍵（32バイト）を永続的な `PeerId` として使用する。
- すべてのワイヤーパケット（`WirePacket`）は送信者のEd25519秘密鍵で署名され、受信側で検証される。

### 1.3 チャット通信スコープ
1. **全体ブロードキャスト (`ChatScope::Broadcast`)**: ルーム内（接続中の全ピア）へ配信（`#全体`）。
2. **グループチャット (`ChatScope::Group`)**: 作成されたチャンネル／グループに所属するメンバーへ配信。
3. **1対1チャット (`ChatScope::Direct`)**: 指定した `PeerId` のみに直接送信（DM）。

## 2. ワイヤープロトコル (`directcord-protocol`)

フレーミング形式: `[4-byte Big-Endian Length][Postcard Serialized WirePacket]`（最大フレームサイズ: 16 MiB）

```rust
struct WirePacket {
    sender: PeerId,          // 32-byte Ed25519 verifying key
    signature: [u8; 64],     // Ed25519 signature over postcard(payload)
    payload: PacketPayload,
}
```

主な `PacketPayload` バリアント:
- `Hello { display_name, quic_port }`: 接続直後のハンドシェイク
- `PeerDirectory { peers }`: 親機・ピア間での参加者情報共有
- `Chat(ChatMessage)`: 全体 / グループ / DM のテキストメッセージ（`reply_to` 対応）
- `GroupCreate(GroupInfo)` / `GroupJoin { group_id }` / `GroupLeave { group_id }`
- `Typing { scope, is_typing }`: 入力中インジケーター
- `Reaction { message_id, emoji, added }`: 絵文字リアクション（Phase 2）
- `FileOffer` / `FileChunk`: ファイル・画像転送（Phase 3）

## 3. UI設計（Phase 2: Tauri v2）

Discordに近いダークテーマ・3ペイン構成を **Tauri v2 + React + TypeScript + Tailwind CSS** で実装する。

- **左端バー**: ルーム（サーバー）切替・ルーム作成／参加ボタン・DM切替
- **左サイドバー**: `#全体`、グループチャンネル一覧、DM一覧、下部に自分のプロフィール＆接続ステータス
- **中央メインエリア**: メッセージタイムライン（Markdown・画像プレビュー・リプライ・リアクション）、タイピング表示、入力欄（D&D添付）
- **右サイドバー**: オンラインメンバー一覧（クリックで即DM開始）

## 4. 段階的開発＆テスト計画

| マイルストーン | 内容 | ユーザー実機テスト内容 |
| :--- | :--- | :--- |
| **Milestone 1（現在）** | 仕様策定、プロトコル、QUIC P2P、Wi-Fi Direct制御、疎通テストCLI、Windows CI | 2台のWindows PCでWi-Fi Direct接続＋全体/グループ/DMの送受信テスト |
| **Milestone 2** | Tauri v2 Discord風UI + SQLite履歴保存 + リアルタイム同期 | UIの目視確認・操作感チェック・2台間でのチャット実機テスト |
| **Milestone 3** | ファイル・画像D&D転送、リプライ、リアクション、Markdown、差分同期 | 画像/ファイル転送速度・表示確認、再接続同期テスト |
| **Milestone 4** | ボイスチャット（Opus + QUIC Datagram）、ホスト離脱時フォールバック | 音声通話テスト・安定性確認 |
