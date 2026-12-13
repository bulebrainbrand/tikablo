# Bloxd 近接ボイスチャット

Bloxd のロビーから取得した座標をもとに、近くにいる相手の声だけを聞けるボイスチャットです。
音声は Cloudflare Realtime SFU（旧 Cloudflare Calls）で中継し、バックエンドは
HTTP（設定・静的ファイル）と WebSocket（シグナリング）だけを扱います。メディアはバックエンドを通りません。

## 構成

```
Bloxd ロビー（Playwright）
        │ 50ms ごとに座標 JSON
        ▼
packages/server
  index.ts     座標の取得
  server.ts    Hono + @hono/node-server の起動
  voice-room.ts 近接判定・pull / close・再交渉の制御
  app.ts       /api/config, /ws, 静的ファイル
        │ HTTPS（App Secret）
        ▼
Cloudflare Realtime SFU ◀──── WebRTC（音声）────▶ ブラウザ
        ▲
        └── cloudflared（HTTP / WebSocket のみ。メディアは通りません）
```

- 1 サーバー = 1 ルーム。ルームの作成・選択はありません。
- 参加者の識別子は Bloxd のユーザー名です。
- 誰の声を聞くかはサーバーだけが決めます。クライアントから購読を要求することはできません。
- 距離が 32 以下になったペアを pull し、36 を超えると close します（ヒステリシス）。
  座標が届いていないユーザーは誰も購読せず、誰からも購読されません。
- クライアントへ送るのは「購読中の相手との距離」と「受信 mid → ユーザー名」だけです。
  他人の座標そのものは送りません。

## 必要なもの

- Node.js 24 以降
- [Vite+](https://viteplus.dev/)（`vp` / `vpx` コマンド）
- Cloudflare Realtime SFU の App ID / App Secret
- 座標を読み取るための Bloxd のロビー URL（`packages/server/src/index.ts` の `LOBBY_URL`）
- サーバー側で Bloxd のロビーを開く Chromium が動く環境（GUI あり）
- 公開する場合は cloudflared

## セットアップ

```bash
vp install
```

### 環境変数

PowerShell の例:

```powershell
$env:SFU_APP_ID = "..."          # Cloudflare Realtime SFU の App ID
$env:SFU_APP_SECRET = "..."      # App Secret（ブラウザには絶対に渡さない）
$env:PORT = "8787"               # 省略時は 8787
```

| 変数                    | 既定値                               | 説明                                                         |
| ----------------------- | ------------------------------------ | ------------------------------------------------------------ |
| `SFU_APP_ID`            | （必須）                             | SFU の App ID                                                |
| `SFU_APP_SECRET`        | （必須）                             | SFU の App Secret。サーバープロセス内だけで使う              |
| `PORT`                  | `8787`                               | HTTP / WebSocket の待ち受けポート                            |
| `STATIC_DIR`            | `packages/page/dist`                 | ブラウザ用ビルドの場所                                       |
| `SFU_BASE_URL`          | `https://rtc.live.cloudflare.com/v1` | SFU API のベース URL                                         |
| `POSITION_HEARTBEAT_MS` | `30000`                              | この時間座標が届かないユーザーを購読対象外にする（0 で無効） |

### ビルドと起動

```bash
# ブラウザ用の静的ファイルを作る
cd packages/page
vp build
cd ../..

# サーバーを起動する（Bloxd のロビーを開く Chromium も一緒に起動します）
cd packages/server
vpx src/server.ts
```

`http://localhost:8787` をブラウザで開き、Bloxd と同じユーザー名で参加します。

### Cloudflare Tunnel で公開する

別のターミナルで:

```bash
cloudflared tunnel --url http://localhost:8787
```

表示された `https://....trycloudflare.com` を Bloxd の参加者に共有します。
cloudflared が通すのは HTTP と WebSocket だけです。音声はブラウザと SFU の間の
WebRTC（STUN: `stun.cloudflare.com:3478`）で直接流れます。

> STUN のみを使うため、対称 NAT などでは接続できないことがあります。
> その場合は TURN を追加してください（`packages/server/src/server.ts` の `ICE_SERVERS`）。

## 動作の流れ

1. 参加ボタンのクリック内で `AudioContext` を `resume` し、マイクを取得します。
2. ブラウザがマイクを含む offer を作り、ICE 候補を集め終えてから WebSocket で送ります。
3. サーバーが `sessions/new` → `tracks/new(local)` を呼び、SFU の answer を `joined` として返します。
   ブラウザはこの answer を `setRemoteDescription` してから、以降の再交渉 offer を処理します。
4. 座標が近いペアについて、聞き手セッションへ `tracks/new(remote)` を 1 リクエストにまとめて送ります。
   SFU が offer を返したら WebSocket でブラウザへ転送し、answer を `renegotiate` に渡します。
5. 受信した音声トラックは `GainNode` を通し、距離 2 以下で 1、32 で 0 になるよう
   `setTargetAtTime` で滑らかに音量を変えます。Chrome 対策として muted の `<audio>` にも
   同じ `MediaStream` を繋ぎます。
6. 距離が 36 を超えたら `tracks/close`（`force: true`）で購読を閉じます。

SFU のセッションには秒間 50 リクエストの制限があるため、同じセッションへの変更は
1 バッチ（`tracks/new` 最大 1 回 + `tracks/close` 最大 1 回）にまとめています。
SDP の再交渉中は次の変更を送らず、answer を受理してから続きを処理します。

## 確認

```bash
vp test    # 近接判定・SFU クライアント・VoiceRoom のテスト
vp check   # 整形・lint・型チェック
```

ブラウザを含めた疎通確認（偽 SFU + 実サーバー + Chromium 2 体）:

```bash
cd packages/page
vp build
cd ../..
vpx packages/server/scripts/smoke/smoke.ts
```

`ALL OK` と表示されれば、参加・双方向の購読・距離に応じた再生・離脱時の close まで
通っています。実 SFU の App ID / Secret は使いません。

## 主なファイル

| パス                                | 内容                                                   |
| ----------------------------------- | ------------------------------------------------------ |
| `packages/server/src/index.ts`      | Bloxd のロビーから 50ms ごとに座標を取得               |
| `packages/server/src/server.ts`     | Hono サーバーの起動、環境変数、位置取得ループ          |
| `packages/server/src/voice-room.ts` | 近接判定・購読・再交渉の本体                           |
| `packages/server/src/sfu.ts`        | Cloudflare Realtime SFU の Connection API クライアント |
| `packages/server/src/app.ts`        | `/api/config`、`/ws`、静的ファイル配信                 |
| `packages/page/src/main.ts`         | 参加・WebSocket・受信トラックの表示                    |
| `packages/page/src/session.ts`      | `RTCPeerConnection` と offer / answer                  |
| `packages/page/src/audio.ts`        | `GainNode` による距離音量                              |
| `packages/server/scripts/smoke/`    | 偽 SFU とブラウザ 2 体の疎通確認                       |
