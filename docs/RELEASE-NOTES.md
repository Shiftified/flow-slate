# FlowSlate 1.1.0

Download: `FlowSlate-v1.1.0.zip` · Checksum: `FlowSlate-v1.1.0.zip.sha256`

## 日本語

- **長いフロー定義の `.txt` 添付モード**: プロンプト全体が 16,000 文字を超える場合、本文からフロー定義 JSON を切り離し、整形済みの `FlowSlate-<FlowName>-<hash8>.txt` を同時に保存します。AI チャットの入力文字数制限や `.json` 拡張子の添付制限を回避できます。
- **配信方法の手動切り替えと再ダウンロード**: 手順 2 の「チャット設定」から「自動 / 常にプロンプトへ含める / 常に .txt ファイルで添付」を選べます。再コピー時の重複保存を防ぎ、専用の `.txt を再ダウンロード` ボタンからいつでも保存し直せます。
- **添付忘れ時の案内ルール**: `.txt` ファイルが添付されていない場合、AI が推測で回答せず、同時保存されたファイルの添付を案内するようプロンプト契約を更新しました。

## ภาษาไทย

- **โหมดแนบไฟล์ `.txt` สำหรับโฟลว์ขนาดยาว**: เมื่อพรอมป์ต์ทั้งหมดเกิน 16,000 ตัวอักษร แอปจะแยก JSON นิยามโฟลว์ออกจากพรอมป์ต์และบันทึกเป็นไฟล์ `FlowSlate-<FlowName>-<hash8>.txt` ไปพร้อมกัน เพื่อหลีกเลี่ยงขีดจำกัดจำนวนตัวอักษรและการบล็อกนามสกุล `.json` ในแชต AI
- **สลับวิธีส่งนิยามและดาวน์โหลดซ้ำได้**: เลือกโหมด "อัตโนมัติ / ใส่ในพรอมป์ต์เสมอ / แนบเป็นไฟล์ .txt เสมอ" ได้ใน "ตั้งค่าแชต" ของขั้นตอนที่ 2 พร้อมปุ่ม `ดาวน์โหลด .txt อีกครั้ง` โดยไม่ดาวน์โหลดซ้ำเมื่อคัดลอกพรอมป์ต์ใหม่
- **ข้อความแจ้งเตือนเมื่อลืมแนบไฟล์**: ปรับปรุงข้อกำหนดในพรอมป์ต์ให้แชต AI แจ้งผู้ใช้ให้แนบไฟล์ `.txt` ที่ดาวน์โหลดไว้ แทนการคาดเดาโครงสร้างโฟลว์เอง

## English

- **`.txt` attachment mode for long flows**: When a prompt exceeds 16,000 characters, FlowSlate omits inline JSON from the copied prompt and downloads pretty-printed UTF-8 JSON as `FlowSlate-<FlowName>-<hash8>.txt`, avoiding chat character limits and `.json` upload restrictions.
- **Delivery mode setting and re-download action**: Choose between Auto, Always include in prompt, and Always attach as `.txt` file in Step 2 **Chat settings**, with a dedicated **Download .txt again** button and no duplicate downloads on prompt recopy.
- **Missing-attachment prompt safeguard**: Updated prompt instructions so AI chats ask for the downloaded `.txt` file in plain user language when it is not attached instead of guessing the flow structure.
