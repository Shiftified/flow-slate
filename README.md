<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/readme-banner-dark.png">
    <img src="docs/img/readme-banner.png" alt="FlowSlate" width="960">
  </picture>
</p>

# FlowSlate

**日本語** · [ภาษาไทย](README.th.md) · [English](README.en.md)

Power Automate の既存フローを、いつもの AI チャットで手早く直すための Windows アプリです。
ブラウザー上でアクションを一つずつ手直しする代わりに、「ここをこう変えて」と AI に頼み、差分と図で確かめてから安全に反映できます。

https://github.com/user-attachments/assets/490f830c-821f-4a81-9c6f-bd1cf1017e5f

<p align="center">
  <a href="https://github.com/Shiftified/flow-slate/releases/download/v1.1.0/FlowSlate-v1.1.0.zip">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/img/download-ja-dark.png">
      <img src="docs/img/download-ja.png" alt="最新版をダウンロード（Windows）" width="372">
    </picture>
  </a>
  <br>
  <sub>Windows 向け（v1.1.0・無料・インストール不要） · <a href="https://github.com/Shiftified/flow-slate/releases/latest">更新内容・ほかのファイルを見る</a></sub>
</p>

## そのまま安心して始められる理由

- **インストールも管理者権限も不要**：ZIP を展開して開くだけ。すべて自分の PC の中で動きます。
- **AI の API キー不要**：会社で許可されている AI チャット（Copilot・ChatGPT など）へ自分でコピペして使うため、フローの内容が勝手に外部へ送られることはありません。
- **壊さず試せる設計**：適用した変更は 1 回で元に戻せ、反映前の状態も自動でバックアップします。他の人が先に更新していた場合は上書きを止めます。

## はじめ方

1. 上の **最新版をダウンロード（Windows）** ボタンから ZIP ファイルをダウンロードします。
   （ページ上部にある緑色の `Code` ボタンではなく、上のダウンロードボタンを使ってください）
2. ダウンロードした ZIP ファイルを右クリックして **すべて展開** を選び、好きなフォルダーに展開します。
3. 展開したフォルダーの中にある `Start FlowSlate.cmd` をダブルクリックします（初回だけ必要なツールの準備で少し待ちます）。
4. ブラウザーが開いたら会社のアカウントでサインインし、直したいフローを選んで AI チャットと往復しながら編集・反映します。

## 画面イメージ

![FlowSlate の編集画面と AI 変更の差分表示](docs/img/editor-ja.png)

![変更前後のフロー図を比較する画面](docs/img/diagram-ja.png)

## ドキュメント

- [操作ガイド](docs/USER-GUIDE.md)
- [リリースノート](docs/RELEASE-NOTES.md)

<details>
<summary>開発者・ライセンス情報</summary>

- [開発者向け情報（英語）](docs/DEVELOPMENT.md)
- [サードパーティライセンス](docs/THIRD-PARTY-NOTICES.md)
- [MIT License](LICENSE)

</details>

_FlowSlate は独立したツールであり、Microsoft の公式製品ではありません。_
