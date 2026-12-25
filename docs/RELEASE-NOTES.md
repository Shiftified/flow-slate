# FlowSlate 1.2.0

Download: `FlowSlate-v1.2.0.zip` · Checksum: `FlowSlate-v1.2.0.zip.sha256`

## 日本語

- **ローカル JSON・バックアップの読み込みと AI 統合（リベース）**: `.local/backups/` の自動バックアップや手元の JSON ファイルをエディターへ読み込み、最新のクラウド版と比較できます。Power Automate 側で先に更新があった場合も、`AIで統合（リベース）` から双方の変更を統合するプロンプトを作成できます。
- **対象スコープ固定と静的到達範囲の確認**: 変更を許可するアクションやスコープを固定し、範囲外の編集を適用前にブロックできます。`静的到達範囲を確認` から後続のデータ参照・実行順・外部接続境界への影響も一覧できます。
- **参照アクションの安全な構造添付**: `参照アクションを添付…` から他のフローにある実績済みコネクターアクションを選び、文字列や式をすべてプレースホルダーに置き換えた安全な骨格としてプロンプトへ添付できます。
- **変更レビューのリネーム整理とリスク検知**: 内容を変えないアクション名の変更を折り畳んで表示し、並列ループでの同一変数書き込み、タイムアウト・再試行設定の変更、`runAfter` の依存欠落や紛らわしい文字などを事前に警告します。アップロード拒否時にプロバイダー側のエラーコードが特定できない場合も、ローカル検査で見つかった `runAfter` の欠落から修正依頼を作成できます。
- **複数タブ保護・高速化・Fluent 2 UI**: Fluent 2 に沿った画面デザインへ統一し、複数タブ間のアップロード照合の分離、環境表示時のトリガー一括取得、大規模フローの解析・検索・バックアップ一覧の高速化、角括弧を含むフォルダーや PowerShell 7 環境からの初回セットアップ対応を行いました。

## ภาษาไทย

- **โหลดไฟล์สำรองหรือ JSON ในเครื่อง และรวมการแก้ไขด้วย AI**: โหลดไฟล์สำรองอัตโนมัติจาก `.local/backups/` หรือไฟล์ JSON ในเครื่องเข้ามาเปรียบเทียบกับฉบับล่าสุดบนคลาวด์ได้ และหากมีการแก้ไข Flow บน Power Automate ไปก่อนแล้ว สามารถใช้ปุ่ม `รวมด้วย AI (รีเบส)` เพื่อสร้าง Prompt สำหรับรวมการเปลี่ยนแปลงทั้งสองฝั่งเข้าด้วยกันได้
- **ล็อกขอบเขตเป้าหมายและตรวจสอบผลกระทบแบบสแตติก**: ล็อกเฉพาะ Action หรือขอบเขตที่อนุญาตให้แก้ไขเพื่อป้องกันการแก้ไขอันไม่พึงประสงค์นอกขอบเขต พร้อมดูผลกระทบต่อการอ้างอิงข้อมูล ลำดับการทำงาน และขอบเขตการเชื่อมต่อภายนอกได้จาก `ตรวจสอบขอบเขตที่ไปถึงได้แบบสแตติก`
- **แนบโครงสร้าง Action อ้างอิงอย่างปลอดภัย**: เลือก Action ของตัวเชื่อมต่อที่ใช้งานได้จริงจาก Flow อื่นผ่าน `แนบ Action อ้างอิง…` โดยแอปจะแทนที่ข้อความและนิพจน์ทั้งหมดด้วยค่าจำลองก่อนแนบไปกับ Prompt
- **ยุบรวมการเปลี่ยนชื่อและตรวจจับความเสี่ยงก่อนนำไปใช้**: ยุบรวมการเปลี่ยนชื่อ Action ที่ไม่ได้เปลี่ยนการทำงานให้อ่านง่ายขึ้น พร้อมแจ้งเตือนความเสี่ยง เช่น การเขียนตัวแปรซ้ำกันในลูปขนาน การเปลี่ยนค่าไทม์เอาต์หรือการลองใหม่ อักขระที่ชวนสับสน และการอ้างอิง `runAfter` ที่ขาดหาย รวมถึงช่วยสร้างคำขอแก้ไขเมื่อการอัปโหลดถูกปฏิเสธโดยไม่มีรหัสข้อผิดพลาดที่ระบุได้ชัดเจน
- **ป้องกันการชนกันหลายแท็บ เพิ่มความเร็ว และปรับปรุง UI ตาม Fluent 2**: ปรับปรุงหน้าตาแอปตามแนวทาง Fluent 2 แยกเซสชันตรวจสอบผลการอัปโหลดในแต่ละแท็บ ดึงข้อมูลสรุปทริกเกอร์แบบเป็นชุด เร่งความเร็วการวิเคราะห์ ค้นหา และแสดงรายการไฟล์สำรองสำหรับ Flow ขนาดใหญ่ รวมถึงรองรับการตั้งค่าครั้งแรกในโฟลเดอร์ที่มีวงเล็บเหลี่ยมหรือเมื่อเรียกผ่านสภาพแวดล้อม PowerShell 7

## English

- **Local JSON and backup loading with AI rebase**: Load automatic backups from `.local/backups/` or local JSON files to compare against the latest live flow, and use **Merge with AI (rebase)** to generate a three-way merge prompt when the remote flow changed first.
- **Target scope locking and static reachability**: Lock editing to selected actions or containers so out-of-scope patch operations are blocked before apply, and inspect downstream data references, execution order, and external connection boundaries via **Check static reachability**.
- **Sanitized reference action attachments**: Use **Attach reference actions…** to include working `OpenApiConnection` action structures from other flows with all literal strings and expressions replaced by placeholders.
- **Rename folding and static risk detection**: Collapse pure action renames during patch review and surface risks such as concurrent loop variable writes, modified timeout or retry guardrails, confusable characters, and missing `runAfter` targets, including local repair prompt support when an upload is rejected without a recognized provider error code.
- **Multi-tab upload isolation, faster large-flow handling, and Fluent 2 UI**: Aligned spacing, typography, and colors to Fluent 2, isolated per-tab upload reconciliation, batched trigger-summary reads, sped up large-flow analysis, search, and backup listing, and hardened first-run Windows setup for bracketed paths and inherited PowerShell 7 environments.
