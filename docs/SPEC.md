# DirectCord 仕様書 (Specification)

Windows PC同士でインターネット・ルーターを介さず、**Wi-Fi Direct + QUIC** で通信するDiscord風のモダンなP2Pチャットアプリケーション。

## 1. 全体アーキテクチャ

### 1.1 物理層・ネットワークトポロジー
WindowsのWi-Fi Directは1枚のNICあたりスター型（1対N）のグループ構成をとるため、Discordの「サーバー」概念と対応づける。

- **ルームホスト（Group Owner / Legacy AP）**:
  - Windows WinRT `WiFiDirectAdvertisementPublisher` (`LegacySettings`) によりソフトAPを起動する。
  - SSID規約: `DIRECT-DC-<RoomName>`
  - パスフレーズ: ランダム生成またはユーザー指定（8〜63文字）
  - 同時に `WiFiDirectConnectionListener` で **P2P接続要求**を受け付け、ベンダー固有IE（OUI `D1:C0:4D`, type `0x01`, 値 `DirectCord`）を広告に付与して DirectCord ホストであることを示す。
- **ルーム参加者（Client）**:
  - 周囲の `DIRECT-DC-OPEN-*` を検出したら、まず **Wi-Fi Direct P2P**（`WiFiDirectDevice` + ConfirmOnly のカスタムペアリング、GO Intent 0）で上記IEを持つホストへ接続する。P2Pは仮想アダプターを使うため、PCの通常のWi-Fi接続は維持される。ホストIPは `GetConnectionEndpointPairs` から取得する。
  - P2Pに失敗した場合のみ、従来どおり Legacy AP（SSID）に参加する（ステーションアダプターを使うため通常のWi-Fiは一時的に切れる）。参加前の Wi-Fi プロファイル名を `%LOCALAPPDATA%\DirectCordestore_wifi.txt` に記録し、切断・アプリ終了時に元のWi-Fiへ再接続、DirectCord の一時プロファイルは削除する。異常終了した場合は次回起動時に同ファイルから復帰する。
  - Wi-Fi Directサブネット（例: `192.168.137.0/24`）に参加後、UDPブロードキャスト（ポート `45678`）でサブネット内の全ピアを自動発見する。
- **アプリ層トランスポート**:
  - **QUIC (`quinn` + `rustls`)** を採用（デフォルトポート `45679`）。
  - TLS 1.3による通信路暗号化に加え、1接続内で複数ストリームを多重化できるため、将来の大容量ファイル転送やボイスチャット（QUIC Datagram）とテキストチャットが干渉しない。

### 1.2 認証・アイデンティティ
- サーバーレス・アカウント登録不要。
- 各PCが初回起動時に **Ed25519鍵ペア** を生成し、公開鍵（32バイト）を永続的な `PeerId` として使用する。
- すべてのワイヤーパケット（`WirePacket`）は送信者のEd25519秘密鍵で署名され、受信側で検証される。
- **TLSセッションとPeerIdの結び付け（v0.4〜）:**
  - 各ノードは起動時に自己署名証明書を生成し、サーバー・クライアント両方で提示する（相互TLS 1.3）。
  - 証明書チェーンは検証しないが、TLSハンドシェイク署名は検証する（証明書の秘密鍵を持つことの証明）。
  - 接続直後に送る署名付き `Hello` に自分の証明書の SHA-256 フィンガープリントを含め、受信側はTLSで実際に観測した相手証明書と照合する。一致しなければ切断する。これにより、TLSを自前の証明書で終端する中間者（MITM）を検出できる。
- 1つのQUIC接続上のパケットはすべて、その接続で `Hello` を送った `PeerId` からのものでなければならない（それ以外は破棄）。
- オープン空間のWi-Fiパスフレーズはアプリに埋め込まれた固定値であり、**Wi-Fi層の秘匿性には依存しない**。機密性と本人確認はアプリ層（上記）で担保する。

### 1.3 チャット通信スコープ
1. **全体ブロードキャスト (`ChatScope::Broadcast`)**: ルーム内（接続中の全ピア）へ配信（`#全体`）。
2. **グループチャット (`ChatScope::Group`)**: 作成されたチャンネル／グループに所属するメンバーへ配信。
3. **1対1チャット (`ChatScope::Direct`)**: 指定した `PeerId` のみに直接送信（DM）。

## 2. ワイヤープロトコル (`directcord-protocol`)

フレーミング形式: `[4-byte Big-Endian Length][Postcard Serialized WirePacket]`（最大フレームサイズ: 64 MiB、添付ファイル本体は最大 50 MiB）

プロトコルバージョン: **2**（`PROTOCOL_VERSION`）。`Hello` のバージョンが一致しない相手とは接続しない。QUIC ALPN は `directcord/2`。

```rust
struct WirePacket {
    sender: PeerId,          // 32-byte Ed25519 verifying key
    signature: [u8; 64],     // Ed25519 signature over postcard(payload)
    payload: PacketPayload,
}
```

主な `PacketPayload` バリアント:
- `Hello { display_name, quic_port, protocol_version, tls_fingerprint }`: 接続直後のハンドシェイク（表示名変更時にも再送）
- `Chat(ChatMessage)`: 全体 / グループ / DM のテキストメッセージ（`reply_to` 対応、最大 8,000 文字）
- `FileTransfer { message, data }`: 添付ファイル（メタデータ付き `ChatMessage` と本体を1ストリームで送信）
- `GroupCreate(GroupInfo)`: グループ作成。**作成者が再送した場合は名前・メンバーの更新**として扱う
- `GroupLeave { group_id }`: グループ退出（`GroupJoin` は予約）
- `Typing { scope, is_typing }`: 入力中インジケーター
- `Reaction { message_id, emoji, added }`: 絵文字リアクション
- `MessageEdit { message_id, scope, content, edited_at_ms }` / `MessageDelete { message_id, scope }`: 自分のメッセージの編集・削除
- `VoiceState { channel_id }`: ボイスチャンネルへの参加・退出
- `Ping` / `Pong`

ボイス音声はストリームではなく QUIC Datagram（`"DCVA"` + PeerId + サンプルレート + PCM Int16LE）で送る。受信側は話者を**認証済み接続の相手**として扱い、データグラム内のIDは信用しない。

### 2.1 受信時の検証
| 対象 | ルール |
| :--- | :--- |
| 全パケット | Ed25519署名、接続の `Hello` 送信者と一致すること |
| `Chat` / `FileTransfer` | `message.sender == 送信者`、DMは宛先が自分、グループは送信者と自分が両方メンバー、同一メッセージIDは重複破棄、添付サイズ一致、ファイル名・MIMEのサニタイズ |
| `GroupCreate` | `creator == 送信者`、既存グループIDを別人が上書きすることは不可。自分が外された場合はグループを削除 |
| `MessageEdit` / `MessageDelete` | スコープの検証に加え、アプリ側で「ローカル履歴上の作成者 == 送信者」を確認してから反映 |
| 同一ピアへの重複接続 | 双方が同時に接続した場合、**PeerIdが小さい側が開始した接続**を両者が残し、もう一方を閉じる |

## 3. UI設計（Phase 2: Tauri v2）

Discordに近いダークテーマ・3ペイン構成を **Tauri v2 + React + TypeScript + Tailwind CSS** で実装する。

- **左端バー**: ルーム（サーバー）切替・ルーム作成／参加ボタン・DM切替
- **左サイドバー**: `#全体`、グループチャンネル一覧、DM一覧、下部に自分のプロフィール＆接続ステータス
- **中央メインエリア**: メッセージタイムライン（Markdown・画像プレビュー・リプライ・リアクション）、タイピング表示、入力欄（D&D添付）
- **右サイドバー**: オンラインメンバー一覧（クリックで即DM開始）

## 4. 段階的開発＆テスト計画

| マイルストーン | 内容 | ユーザー実機テスト内容 |
| :--- | :--- | :--- |
| **Milestone 1** | 仕様策定、プロトコル、QUIC P2P、Wi-Fi Direct制御、疎通テストCLI、Windows CI | 2台のWindows PCでWi-Fi Direct接続＋全体/グループ/DMの送受信テスト |
| **Milestone 2** | Tauri v2 Discord風UI + SQLite履歴保存 + リアルタイム同期 | UIの目視確認・操作感チェック・2台間でのチャット実機テスト |
| **Milestone 3** | ファイル・画像D&D転送、リプライ、リアクション、Markdown、差分同期 | 画像/ファイル転送速度・表示確認、再接続同期テスト |
| **v0.4（現在）** | 相互TLS + 署名付きHelloによる本人確認、受信検証、重複接続の整理、メッセージ編集・削除、グループ管理、UI/UX・アニメーション改善 | 2台以上で編集・削除・グループ更新が反映されること、旧版と接続できないことの確認 |
| **Milestone 4** | ボイスのOpus圧縮、ホスト離脱時フォールバック、大容量ファイルの分割転送 | 音声通話テスト・安定性確認 |
