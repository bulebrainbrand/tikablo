# Bloxd 近接ボイスチャット

Bloxd のロビーから取得した座標をもとに、近くにいる相手の声だけを聞けるボイスチャットです。
音声はブラウザ同士の WebRTC（フルメッシュ）で直接流れ、バックエンドは HTTP（設定・静的ファイル）と
WebSocket（近接判定・シグナリング）だけを扱います。メディアはバックエンドを通りません。

## 構成

```
Bloxd ロビー（Playwright）
        │ 50ms ごとに座標 JSON
        ▼
packages/server（Hono + @hono/node-server）
  index.ts       座標の取得
  server.ts      起動・環境変数・ICE サーバーの設定
  voice-room.ts  近接判定・許可ペア・シグナリング中継
  app.ts         /api/config, /ws, 静的ファイル
        │ WebSocket（シグナリングのみ）
        ▼
cloudflared（HTTP / WebSocket のみ）
        │
   ブラウザ A ◀──── WebRTC（音声、P2P 直結）────▶ ブラウザ B
```

- 1 サーバー = 1 ルーム。ルームの作成・選択はありません。
- 参加者の識別子は Bloxd のユーザー名です。
- 誰と繋ぐかはサーバーだけが決めます。クライアントから接続を要求することはできません。
- 距離が 32 以下になったペアを接続し、36 を超えると切断します（ヒステリシス）。
  座標が届いていないユーザーは誰とも繋がらず、誰からも繋がれません。
- 接続中のペアごとに `RTCPeerConnection` を 1 本作ります。音声はブラウザ同士で直接流れます。
- クライアントへ送るのは「接続中の相手との距離」だけです。他人の座標そのものは送りません。
- ペアを許可するたびに世代番号を付け、古い世代の offer / answer / ICE candidate は
  サーバーとクライアントの両方で無視します。

## 必要なもの

- Node.js 24 以降
- [Vite+](https://viteplus.dev/)（`vp` / `vpx` コマンド）
- 座標を読み取るための Bloxd のロビー URL（`packages/server/src/index.ts` の `LOBBY_URL`）
- サーバー側で Bloxd のロビーを開く Chromium が動く環境（GUI あり）
- 公開する場合は cloudflared
- 対称 NAT などの環境で繋ぐ場合のみ TURN サーバー

## セットアップ

```bash
vp install
```

### 環境変数

PowerShell の例:

```powershell
$env:PORT = "8787"               # 省略時は 8787

# 任意: 対称 NAT などで必要な場合だけ TURN を足す
$env:TURN_URL = "turn:turn.example.com:3478"
$env:TURN_USERNAME = "..."
$env:TURN_CREDENTIAL = "..."
```

| 変数                    | 既定値               | 説明                                                            |
| ----------------------- | -------------------- | --------------------------------------------------------------- |
| `PORT`                  | `8787`               | HTTP / WebSocket の待ち受けポート                               |
| `STATIC_DIR`            | `packages/page/dist` | ブラウザ用ビルドの場所                                          |
| `POSITION_HEARTBEAT_MS` | `30000`              | この時間座標が届かないユーザーを誰とも繋がない（0 で無効）      |
| `TURN_URL`              | （なし）             | TURN の URL。カンマ区切りで複数指定できる。未設定なら STUN のみ |
| `TURN_USERNAME`         | （なし）             | TURN のユーザー名（任意）                                       |
| `TURN_CREDENTIAL`       | （なし）             | TURN のクレデンシャル（任意）。`/api/config` でブラウザへ渡る   |

既定の ICE サーバーは `stun:stun.cloudflare.com:3478` だけです。
TURN のクレデンシャルはブラウザが TURN に接続するために必要なので、`/api/config` で公開されます。
本番では短期間だけ有効な資格情報を発行することを推奨します。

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
cloudflared が通すのは HTTP と WebSocket だけです。音声はブラウザ同士の WebRTC で直接流れます。

> STUN だけでは、対称 NAT の組み合わせなどで接続できないことがあります。
> その場合は TURN を設定してください（`TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL`）。

## 動作の流れ

1. 参加ボタンのクリック内で `AudioContext` を `resume` し、マイクを取得します。
2. ブラウザが WebSocket で `join` を送り、サーバーが `joined` を返します。
3. サーバーは 50ms ごとの座標から近接ペアを計算します。近いペアには両者へ
   `connect`（相手の名前・役割・世代番号）を送ります。ユーザー名が辞書順で小さい側が
   offerer になります。
4. offerer が offer を作り、answerer が answer を返します。ICE candidate は
   trickle で WebSocket 経由で中継されます。サーバーは許可ペアの当事者からの
   シグナリングだけを中継し、`from` は接続から付与します。
5. 音声はブラウザ同士で直接流れます。受信した音声トラックは `GainNode` を通し、
   距離 2 以下で 1、32 で 0 になるよう `setTargetAtTime` で滑らかに音量を変えます。
   Chrome 対策として muted の `<audio>` にも同じ `MediaStream` を繋ぎます。
6. 距離が 36 を超えた、座標が届かなくなった、退出した、などの場合は両者へ
   `disconnect` を送り、クライアントはその `RTCPeerConnection` を閉じます。

同じペアで `disconnect` → `connect` が起きても、世代番号が変わるため古い接続の
offer / answer / candidate は処理されません。

## セキュリティと制約

- サーバーは「許可ペアの当事者」からのシグナリングだけを中継し、SDP と ICE candidate には
  サイズ上限を設けています。クライアントが `from` を偽装しても、サーバーは接続のユーザー名を使います。
- **一度接続が成立すると、改造クライアントは `disconnect` を無視して通話を続けられます。**
  P2P の音声はサーバーを通らないため、サーバーが確立済みの音声を強制停止する手段はありません。
  サーバーが制御できるのは、新しいペアを許可するかどうかと、シグナリングを中継するかどうかです。
- 対称 NAT などでは STUN だけでは接続できないため、TURN が必要です。
- cloudflared は HTTP / WebSocket のみを通します。TURN を使う場合は、ブラウザから TURN サーバーへ
  直接到達できる必要があります。

## 確認

```bash
vp test    # 近接判定・プロトコル・VoiceRoom・ICE 設定のテスト
vp check   # 整形・lint・型チェック
```

ブラウザを含めた疎通確認（実サーバー + Chromium 2 体、P2P 直結）:

```bash
cd packages/page
vp build
cd ../..
vpx packages/server/scripts/smoke/smoke.ts
```

`ALL OK` と表示されれば、参加・connect・offer / answer / trickle ICE・距離に応じた再生・
離脱時の disconnect まで通っています。

## 主なファイル

| パス                                | 内容                                                   |
| ----------------------------------- | ------------------------------------------------------ |
| `packages/server/src/index.ts`      | Bloxd のロビーから 50ms ごとに座標を取得               |
| `packages/server/src/server.ts`     | Hono サーバーの起動、環境変数、位置取得ループ          |
| `packages/server/src/voice-room.ts` | 近接判定・許可ペア・シグナリング中継の本体             |
| `packages/server/src/protocol.ts`   | WebSocket メッセージの型・検証・サイズ上限             |
| `packages/server/src/app.ts`        | `/api/config`、`/ws`、静的ファイル配信                 |
| `packages/page/src/main.ts`         | 参加・WebSocket・connect / disconnect・音声の表示      |
| `packages/page/src/session.ts`      | 1 ペア分の `RTCPeerConnection` と offer / answer / ICE |
| `packages/page/src/audio.ts`        | `GainNode` による距離音量                              |
| `packages/server/scripts/smoke/`    | 実サーバーとブラウザ 2 体の疎通確認                    |
