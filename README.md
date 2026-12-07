# DirectCord

Windows PC同士でインターネットやルーターを介さずに、**Wi-Fi Direct + QUIC** で通信するRust製P2Pチャットアプリです。

詳細な仕様は [docs/SPEC.md](docs/SPEC.md) を参照してください。

## 現在のステータス: v0.4（Milestone 3 + 機能強化）

| 構成要素 | 内容 |
| :--- | :--- |
| `directcord-protocol` | Ed25519署名付きワイヤープロトコル（v2）。全体 / グループ / DM、編集・削除、リアクション、ボイス状態 |
| `directcord-net` | QUIC (`quinn`) P2Pノード、UDPビーコン自動発見、相互TLS + 署名付きHelloによる本人確認、受信検証 |
| `directcord-wifidirect` | Windows WinRT Wi-Fi Direct ホスト（P2P + Legacy AP）、P2P接続、周辺スキャン、元のWi-Fiへの自動復帰 |
| `directcord-storage` | SQLite に鍵・履歴・グループ・リアクション・編集履歴を保存、添付ファイルはローカル保存 |
| `apps/directcord-desktop` | Tauri v2 + React の Discord風デスクトップアプリ |
| `directcord-cli-test` | 2台のWindows PCで疎通テストするためのCLI |

### デスクトップアプリの主な機能
- パスワード不要の自動接続（周囲にオープン空間があれば参加、なければ自分がホスト）
  - 参加は **Wi-Fi Direct (P2P)** で行うため、**通常のWi-Fi（インターネット）は切れません**
  - P2Pに失敗したときだけ互換モード（Legacy AP 参加）にフォールバック。このときは切断・終了時に**元のWi-Fiへ自動復帰**し、強制終了された場合も次回起動時に復帰します
- **タスクトレイ常駐**（× で閉じてもバックグラウンドで受信。トレイ右クリック →「終了」で完全終了）、二重起動防止
- **Windows 通知**（すべて / @メンションとDMのみ / オフ）、未読数をトレイのツールチップに表示
- **@メンション**（`@` で候補表示、`@everyone` 対応。自分宛てはハイライト）
- 全体チャット / グループチャット（作成・名前変更・メンバー追加/削除・退出）/ 1対1 DM
- メッセージの **編集・削除**（自分のメッセージのみ。相手側にも反映）、返信（クリックで元メッセージへジャンプ）、リアクション
- 画像・動画・ファイル送信（D&D、**Ctrl+V 貼り付け**：スクリーンショット等の画像データも、エクスプローラーで Ctrl+C したファイルも可。送信前にプレビュー・取り消し可能、最大50MB）、`Downloads\DirectCord` への保存、画像のクリップボードへのコピー
- Markdown（コードブロック、太字、斜体、取り消し線、引用、リンク）と検索ハイライト
- ボイス通話（全員 / 1対1）、話している人のインジケーター
- 日付区切り、新着メッセージへのジャンプボタン、入力中表示（チャンネル別）、トースト通知
- アニメーション（「アニメーションを減らす」設定・OSの視差効果設定にも対応）

### キーボードショートカット
| キー | 動作 |
| :--- | :--- |
| `Enter` / `Shift+Enter` | 送信 / 改行（設定で Ctrl+Enter 送信に変更可） |
| `↑`（入力欄が空のとき） | 直前の自分のメッセージを編集 |
| `@` | メンション候補（`↑` `↓` で選択、`Enter` / `Tab` で決定） |
| `Ctrl+V` | 画像・ファイルを添付（ウィンドウ内のどこでも） |
| `Esc` | 返信・編集・検索・ダイアログをキャンセル |
| `Ctrl+F` | 履歴検索 |
| 削除ボタンを `Shift+クリック` | 確認なしで削除 |

> **注意:** v0.4 でワイヤープロトコルが v2 になりました。旧バージョンとは接続できないため、全員のPCを最新版に更新してください（接続ログに「プロトコルバージョン不一致」と表示されます）。

## ビルド

```powershell
# ワークスペースのテスト
cargo test --workspace

# CLI テストツール
cargo build --release -p directcord-cli-test

# デスクトップアプリ
cd apps/directcord-desktop
npm install
npm run build
cd src-tauri
cargo build --release
```

GitHub Actions の Artifacts から `directcord-test.exe` と `directcord.exe` をダウンロードすることもできます。

## CLI による実機テスト手順（Windows PC 2台）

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
- そのまま文字を入力してEnter → **全体ブロードキャスト**
- `/peers` → 接続中のピア一覧とID確認
- `/dm <IDの先頭数文字> こんにちは` → **1対1 DM**
- `/group create dev` → **グループチャット作成**
- `/group send <group_id> グループメッセージ` → **グループ送信**

### （補足）1台のPC内でのローカル疎通テスト
```powershell
# ターミナル1
.\directcord-test.exe host --name Alice --room Local --no-wifi-direct --port 45679
# ターミナル2
.\directcord-test.exe join --name Bob --no-wifi-direct --port 45680 --connect 127.0.0.1:45679
```
