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

https://github.com/user-attachments/assets/9d82571d-0821-4d08-857f-9b181f58db07

## そのまま安心して始められる理由

- **インストールも管理者権限も不要**：ZIP を展開して開くだけ。すべて自分の PC の中で動きます。
- **AI の API キー不要**：会社で許可されている AI チャット（Copilot・ChatGPT など）へ自分でコピペして使うため、フローの内容が勝手に外部へ送られることはありません。
- **壊さず試せる設計**：適用した変更は 1 回で元に戻せ、反映前の状態も自動でバックアップします。他の人が先に更新していた場合は上書きを止めます。

## 画面イメージ

![FlowSlate の編集画面と AI 変更の差分表示](docs/img/editor-ja.png)

![変更前後のフロー図を比較する画面](docs/img/diagram-ja.png)

## はじめ方

1. [GitHub Releases](https://github.com/Shiftified/flow-slate/releases/latest) から最新版の ZIP ファイルをダウンロードし、任意のフォルダーに展開して `Start FlowSlate.cmd` を開きます。
2. ブラウザーが開いたら会社のアカウントでサインインします。
3. 直したいフローを選び、AI チャットと往復しながら編集・反映します。

## ドキュメント

- [操作ガイド](docs/USER-GUIDE.md)
- [リリースノート](docs/RELEASE-NOTES.md)
- [開発者向け情報（英語）](docs/DEVELOPMENT.md)
- [サードパーティライセンス](docs/THIRD-PARTY-NOTICES.md)
- [MIT License](LICENSE)

_FlowSlate は独立したツールであり、Microsoft の公式製品ではありません。_
