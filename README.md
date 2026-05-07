# Codex Remote Development Web App

iPhone/iPad Safari から、自宅Wi-Fi内のMac上にあるCodexへ開発指示を送るためのフェーズ1プロトタイプです。

## できること

- iPhone/iPadからCodexへ指示を送る
- Codex App Server経由でCodexへ相談を送る
- 折りたたみ式の固定ルールを毎回Codexへ渡す
- チャット欄で今回やりたいことを続けて相談する
- CodexログをWeb画面で見る
- App Serverから承認要求が来た場合に承認/却下する
- GitHub remote URLを入力して `git add` / `commit` / `push` する
- WebゲームのテストプレイURLを登録してiPhone/iPadで開く

## 起動方法

```bash
npm start
```

起動後、画面の「接続情報」に表示されるLAN用URLをiPhone/iPad Safariで開きます。

例:

```text
http://192.168.x.x:4173
```

## 安全上の前提

フェーズ1は自宅Wi-Fi専用です。サーバー側でもローカルネットワーク外からのアクセスは拒否します。

外出先から使う機能はまだ入れていません。外部接続を入れる場合は、認証、HTTPS、VPN/Tailscale/トンネル、操作ログ、危険操作の二重確認が必要です。

## 使い方

1. Macで `npm start` を実行します。
2. iPhone/iPad SafariでLAN用URLを開きます。
3. 「App Server起動」を押します。
4. 必要なら「固定ルール」を開いて、毎回Codexへ渡したい前提を調整します。
5. 「今回の相談」のチャット欄からCodexへ話しかけます。
6. ログと承認待ちを確認します。
7. ゲームURLを登録して「開く」からテストプレイします。
8. GitHubに保存するときはremote URLを入力して「確認してGitHubへ保存」を押します。

## 連携方式

### App Server

`codex app-server` をWebSocketで起動し、JSON-RPCでCodexへ指示を送ります。承認やログ連携もこの方式で育てます。
