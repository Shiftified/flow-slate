<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/readme-banner-dark.png">
    <img src="docs/img/readme-banner.png" alt="FlowSlate" width="960">
  </picture>
</p>

# FlowSlate

[日本語](README.md) · **ภาษาไทย** · [English](README.en.md)

แอปพลิเคชันบน Windows ที่ช่วยให้คุณแก้ไข Flow ที่มีอยู่ใน Power Automate ได้รวดเร็วยิ่งขึ้น ด้วยแชต AI ที่คุณใช้งานอยู่เป็นประจำ
แทนที่จะต้องแก้ไข Action ทีละรายการในเบราว์เซอร์ คุณสามารถบอก AI ได้เลยว่าต้องการปรับอะไร พร้อมตรวจสอบความต่างและแผนภาพ Flow ก่อนและหลังแก้ไข ก่อนบันทึกกลับไปยัง Power Automate อย่างปลอดภัย

https://github.com/user-attachments/assets/5ec3dd26-8a97-4df2-ad8a-3c4abf9be9d3

<p align="center">
  <a href="https://github.com/Shiftified/flow-slate/releases/download/v1.1.0/FlowSlate-v1.1.0.zip">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/img/download-th-dark.png">
      <img src="docs/img/download-th.png" alt="ดาวน์โหลดเวอร์ชันล่าสุด (Windows)" width="372">
    </picture>
  </a>
  <br>
  <sub>สำหรับ Windows (v1.1.0 · ฟรี · ไม่ต้องติดตั้ง) · <a href="https://github.com/Shiftified/flow-slate/releases/latest">ดู Release Notes และไฟล์ทั้งหมด</a></sub>
</p>

## พร้อมใช้งานได้ทันที

- **ไม่ต้องติดตั้ง ไม่ต้องใช้สิทธิ์ผู้ดูแลระบบ**: แตกไฟล์ ZIP แล้วเปิดใช้งานได้ทันที ทุกอย่างทำงานบนเครื่องของคุณเอง
- **ไม่ต้องใช้ API Key ของ AI**: เพียงคัดลอกและวางข้อความกับแชต AI ที่องค์กรอนุญาต (เช่น Copilot หรือ ChatGPT) โดยแอปจะไม่ส่งข้อมูลของ Flow ออกไปเองโดยอัตโนมัติ
- **แก้ไขได้อย่างปลอดภัย**: ย้อนกลับการเปลี่ยนแปลงทั้งชุดได้ในคลิกเดียว สำรองข้อมูลก่อนอัปเดตโดยอัตโนมัติ และป้องกันการบันทึกทับหากมีคนอื่นแก้ไข Flow ไปก่อนแล้ว

## เริ่มต้นใช้งาน

1. กดปุ่ม **ดาวน์โหลดเวอร์ชันล่าสุด (Windows)** ด้านบนเพื่อดาวน์โหลดไฟล์ ZIP
   (ใช้ปุ่มดาวน์โหลดด้านบน ไม่ใช่ปุ่ม `Code` สีเขียวที่ด้านบนสุดของหน้า)
2. คลิกขวาที่ไฟล์ ZIP ที่ดาวน์โหลดมา เลือก **Extract All** (แตกไฟล์ทั้งหมด) ลงในโฟลเดอร์ที่ต้องการ
3. ดับเบิลคลิก `Start FlowSlate.cmd` ในโฟลเดอร์ที่แตกไฟล์แล้ว (การเปิดครั้งแรกจะรอสักครู่เพื่อให้ระบบเตรียมเครื่องมือที่จำเป็นให้โดยอัตโนมัติ)
4. เมื่อเบราว์เซอร์เปิดขึ้น ให้ลงชื่อเข้าใช้ด้วยบัญชีบริษัทของคุณ เลือก Flow ที่ต้องการแก้ไข ทำงานร่วมกับแชต AI และตรวจสอบการเปลี่ยนแปลงก่อนอัปโหลดกลับไปยัง Power Automate

## ตัวอย่างหน้าจอ

![หน้าจอแก้ไข Flow พร้อมแสดงความต่างของการแก้ไขจาก AI](docs/img/editor-th.png)

![แผนภาพเปรียบเทียบ Flow ก่อนและหลังการแก้ไข](docs/img/diagram-th.png)

## เอกสารประกอบ

- [คู่มือการใช้งาน](docs/USER-GUIDE.th.md)
- [Release Notes](docs/RELEASE-NOTES.md)

<details>
<summary>สำหรับนักพัฒนาและสัญญาอนุญาต</summary>

- [ข้อมูลสำหรับนักพัฒนา (ภาษาอังกฤษ)](docs/DEVELOPMENT.md)
- [Third-party Software](docs/THIRD-PARTY-NOTICES.md)
- [สัญญาอนุญาต MIT](LICENSE)

</details>

_FlowSlate เป็นเครื่องมือที่พัฒนาขึ้นอย่างอิสระ และไม่ใช่ผลิตภัณฑ์อย่างเป็นทางการของ Microsoft_
