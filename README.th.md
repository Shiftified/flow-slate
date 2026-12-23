<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/readme-banner-dark.png">
    <img src="docs/img/readme-banner.png" alt="FlowSlate" width="960">
  </picture>
</p>

# FlowSlate

[日本語](README.md) · **ภาษาไทย** · [English](README.en.md)

แอปพลิเคชันบน Windows ที่จะช่วยให้คุณแก้ไข Flow ที่มีอยู่ใน Power Automate ได้รวดเร็วยิ่งขึ้น ด้วย AI ที่คุณใช้งานอยู่เป็นประจำ
แทนที่จะต้องแก้ไข Action ทีละรายการใน Power Automate คุณสามารถบอก AI ได้เลยว่าต้องการแก้ไขอะไร พร้อมตรวจสอบความแตกต่างและแผนภาพ Flow ก่อนและหลังแก้ไข ก่อนบันทึกการเปลี่ยนแปลงกลับไปยัง Power Automate อย่างปลอดภัย

## พร้อมใช้งานได้ทันที

- **ไม่ต้องติดตั้ง ไม่ต้องใช้สิทธิ์ผู้ดูแลระบบ**: แตกไฟล์ ZIP แล้วเปิดใช้งานได้ทันที ทุกอย่างทำงานบนเครื่องของคุณเอง
- **ไม่ต้องใช้ API Key ของ AI**: เพียงคัดลอกและวางข้อมูลใน AI ที่องค์กรอนุญาตให้ใช้งาน (เช่น Copilot หรือ ChatGPT) FlowSlate จะไม่ส่งข้อมูลของ Flow ไปยังแชต AI โดยอัตโนมัติ
- **แก้ไข Flow ได้อย่างปลอดภัย**: สามารถย้อนกลับการเปลี่ยนแปลงทั้งชุดได้ในคลิกเดียว ระบบจะสำรองข้อมูลก่อนอัปเดตโดยอัตโนมัติ และป้องกันการบันทึกทับหากมีผู้ใช้งานคนอื่นแก้ไข Flow ไปก่อนแล้ว

## ตัวอย่างหน้าจอ

![หน้าจอแก้ไข Flow พร้อมแสดงการเปลี่ยนแปลงที่ AI แนะนำ](docs/img/editor-th.png)

![แผนภาพเปรียบเทียบ Flow ก่อนและหลังการแก้ไข](docs/img/diagram-th.png)

## เริ่มต้นใช้งาน

1. ดาวน์โหลด `FlowSlate-v1.1.0.zip` จาก [GitHub Releases](https://github.com/Shiftified/flow-slate/releases/latest) แตกไฟล์ลงในโฟลเดอร์ แล้วเปิด `Start FlowSlate.cmd`
2. เมื่อเบราว์เซอร์เปิดขึ้น ให้ลงชื่อเข้าใช้ด้วยบัญชีบริษัทของคุณ
3. เลือก Flow ที่ต้องการแก้ไข ใช้ AI ช่วยแก้ไขและตรวจสอบการเปลี่ยนแปลงก่อนอัปเดตกลับไปยัง Power Automate

## ลิงก์ที่เกี่ยวข้อง

- [คู่มือการใช้งาน](docs/USER-GUIDE.th.md) · [Release Notes](docs/RELEASE-NOTES.md) · [Development (EN)](docs/DEVELOPMENT.md) · [Third-party Software](docs/THIRD-PARTY-NOTICES.md) · [MIT License](LICENSE)
- สำหรับรันจาก Source Code (Node.js 22.12+): `npm ci` → `npm run build` → `npm start`

_FlowSlate เป็นเครื่องมือที่พัฒนาขึ้นอย่างอิสระ และไม่ใช่ผลิตภัณฑ์อย่างเป็นทางการของ Microsoft_
