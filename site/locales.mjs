export const SITE_LANGUAGE_ORDER = ['ja', 'th', 'en'];

export const SITE_LOCALES = {
  ja: {
    code: 'ja',
    outSubdir: '',
    assetPrefix: './assets',
    langLinks: { ja: './', th: './th/', en: './en/' },
    label: '日本語',
    stageMax: '836px',
    fontFamily:
      "'BIZ UDPGothic','Yu Gothic UI','Hiragino Sans','Hiragino Kaku Gothic ProN','Meiryo',sans-serif",
    lineBreak: 'strict',
    videoUrl: 'https://github.com/user-attachments/assets/490f830c-821f-4a81-9c6f-bd1cf1017e5f',
    guideUrl: 'https://github.com/Shiftified/flow-slate/blob/main/docs/USER-GUIDE.md',
    title: 'FlowSlate — Power Automate の既存フローを AI チャットで手早く直す',
    description:
      'Power Automate の既存フローを、いつもの社内 AI チャットとコピペして差分と図で確かめてから安全に反映できる無料 Windows アプリ（インストール・管理者権限不要）。',
    h1: 'Power Automate の既存フローを、いつもの AI チャットで手早く直す',
    navAria: { primary: 'ページ内メニュー', lang: '言語切替', footer: '関連ドキュメント' },
    nav: { start: 'はじめ方', screens: '実際の画面', spec: '安心の仕様', guide: '操作ガイド' },
    playLabel: '1分12秒の紹介動画を見る',
    videoAria: '操作の流れを動画で見る（1:12）',
    downloadAlt: '最新版をダウンロード（Windows）',
    meta: ['Windows 10 / 11', '無料（MIT License）', 'インストール・管理者権限不要'],
    startHeading: 'はじめ方',
    steps: [
      {
        title: '1. ZIP をダウンロード',
        body: '上の青いボタンから ZIP ファイルをパソコンに保存します',
      },
      {
        title: '2. 右クリックして「すべて展開」',
        selection: 'すべて展開',
        body: '好きなフォルダーに展開するだけです（インストール不要）',
      },
      {
        titleBeforeCode: '3. ',
        titleAfterCode: ' を開く',
        consoleLines: ['起動準備をしています...', 'この黒い画面はそのままで大丈夫です'],
        body: '黒いコマンド画面が開きますが正常です。そのまま少し待つとブラウザーが自動で開きます',
      },
    ],
    screensHeading: '実際の画面',
    zoomHint: '拡大表示',
    closeLabel: '閉じる',
    shots: {
      diagram: {
        tab: '変更前後のフロー図比較',
        alt: '変更前後のフロー図比較',
        caption: '反映する前に、どこが追加・変更されたか左右のフロー図で見比べられます。',
      },
      editor: {
        tab: 'AI チャット連携と差分確認',
        alt: 'AI チャット連携と差分確認',
        caption: '変更範囲を指定してプロンプトをコピーし、AI の回答を貼り付けて差分を確認します。',
      },
    },
    specSummary: '社内 PC・情報システム部門向けの仕様詳細',
    specRows: [
      [
        'インストール・管理者権限不要',
        '展開したフォルダー内だけで動作し、レジストリ変更もありません。不要になったらフォルダーごと削除できます。',
      ],
      [
        'AI への自動送信なし・API キー不要',
        '会社で許可されている AI チャット（Copilot・ChatGPT など）へ自分でコピペして使うため、フロー定義が外部へ自動送信されません。',
      ],
      [
        '自動バックアップと上書き防止',
        '反映前の状態を自動でローカル保存し、1 回で元に戻せます。他の人が先に更新していた場合は上書きを止めます。',
      ],
      [
        '通信先と検証',
        '広告・解析・テレメトリは一切ありません。通信は初回起動時の公式ランタイム取得（ハッシュ検証付き）とサインイン後の Microsoft 公式 API のみです。',
      ],
    ],
    footer: {
      guide: '操作ガイド',
      releases: 'リリースノート',
      notices: 'サードパーティライセンス',
      disclaimer:
        'FlowSlate は独立したオープンソースツールであり、Microsoft の公式製品ではありません。',
    },
  },
  th: {
    code: 'th',
    outSubdir: 'th',
    assetPrefix: '../assets',
    langLinks: { ja: '../', th: './', en: '../en/' },
    label: 'ไทย',
    stageMax: '1010px',
    fontFamily: "'Leelawadee UI','Segoe UI',Tahoma,'Noto Sans Thai',sans-serif",
    lineBreak: 'auto',
    videoUrl: 'https://github.com/user-attachments/assets/dde9375a-a461-4e6d-b4c7-40ab941df44c',
    guideUrl: 'https://github.com/Shiftified/flow-slate/blob/main/docs/USER-GUIDE.th.md',
    title: 'FlowSlate — แก้ไข Flow ที่มีอยู่ใน Power Automate ได้ไวขึ้นด้วยแชต AI',
    description:
      'แอปบน Windows ฟรีสำหรับปรับแก้ Flow ที่มีอยู่ใน Power Automate ด้วยแชต AI ที่องค์กรอนุญาต ตรวจความต่างและแผนภาพก่อนบันทึกกลับอย่างปลอดภัย ไม่ต้องติดตั้งและไม่ต้องใช้สิทธิ์ผู้ดูแลระบบ',
    h1: 'แก้ไข Flow ที่มีอยู่ใน Power Automate ได้ไวขึ้นด้วยแชต AI ที่ใช้อยู่ประจำ',
    navAria: {
      primary: 'เมนูในหน้านี้',
      lang: 'เปลี่ยนภาษา',
      footer: 'เอกสารและลิงก์ที่เกี่ยวข้อง',
    },
    nav: {
      start: 'เริ่มต้นใช้งาน',
      screens: 'ตัวอย่างหน้าจอ',
      spec: 'ข้อมูลความปลอดภัย',
      guide: 'คู่มือการใช้งาน',
    },
    playLabel: 'ดูวิดีโอแนะนำ 1 นาที 12 วินาที',
    videoAria: 'วิดีโอแนะนำขั้นตอนการใช้งาน (1:12)',
    downloadAlt: 'ดาวน์โหลดเวอร์ชันล่าสุด (Windows)',
    meta: ['Windows 10 / 11', 'ฟรี (MIT License)', 'ไม่ต้องติดตั้ง · ไม่ใช้สิทธิ์แอดมิน'],
    startHeading: 'เริ่มต้นใช้งาน',
    steps: [
      { title: '1. ดาวน์โหลดไฟล์ ZIP', body: 'กดปุ่มสีน้ำเงินด้านบนเพื่อบันทึกไฟล์ ZIP ลงในเครื่อง' },
      {
        title: '2. คลิกขวาแล้วเลือก Extract All',
        selection: 'Extract All... (แตกไฟล์ทั้งหมด)',
        body: 'แตกไฟล์ลงในโฟลเดอร์ที่ต้องการได้ทันที ไม่ต้องติดตั้งโปรแกรม',
      },
      {
        titleBeforeCode: '3. เปิดไฟล์ ',
        titleAfterCode: '',
        consoleLines: ['กำลังเตรียมพร้อมสำหรับการเปิดใช้งาน...', 'เปิดหน้าต่างสีดำนี้ค้างไว้ตามปกติได้เลย'],
        body: 'จะมีหน้าต่างคำสั่งสีดำเปิดขึ้นมาซึ่งเป็นเรื่องปกติ รอสักครู่แล้วเบราว์เซอร์จะเปิดขึ้นมาเอง',
      },
    ],
    screensHeading: 'ตัวอย่างหน้าจอ',
    zoomHint: 'ขยายภาพ',
    closeLabel: 'ปิด',
    shots: {
      diagram: {
        tab: 'เทียบแผนภาพ Flow ก่อนและหลังแก้',
        alt: 'แผนภาพเปรียบเทียบ Flow ก่อนและหลังการแก้ไข',
        caption: 'เทียบดูได้ชัด ๆ ซ้ายขวาว่ามี Action ไหนเพิ่มหรือเปลี่ยนไปบ้าง ก่อนอัปโหลดกลับไปยัง Power Automate',
      },
      editor: {
        tab: 'คุยกับแชต AI และตรวจความต่าง',
        alt: 'หน้าจอแก้ไข Flow พร้อมแสดงความต่างของการแก้ไขจาก AI',
        caption: 'ล็อกขอบเขตที่ต้องการแก้ คัดลอก Prompt ไปยังแชต AI แล้ววางคำตอบกลับมาตรวจความต่างทีละจุด',
      },
    },
    specSummary: 'รายละเอียดทางเทคนิคสำหรับเครื่องบริษัทและฝ่าย IT',
    specRows: [
      [
        'ไม่ต้องติดตั้งและไม่ใช้สิทธิ์แอดมิน',
        'ทำงานภายในโฟลเดอร์ที่แตกไฟล์เท่านั้น ไม่มีการแก้ไข Registry ของ Windows และลบออกได้ทันทีเพียงลบโฟลเดอร์',
      ],
      [
        'ไม่ส่งข้อมูลไปยัง AI เองและไม่ใช้ API Key',
        'ผู้ใช้คัดลอกและวางข้อความกับแชต AI ที่องค์กรอนุญาต (เช่น Copilot หรือ ChatGPT) ด้วยตนเอง แอปจึงไม่ส่งข้อมูลนิยาม Flow ออกไปเองโดยอัตโนมัติ',
      ],
      [
        'สำรองข้อมูลอัตโนมัติและป้องกันการเขียนทับ',
        'บันทึกไฟล์สำรองไว้ในเครื่องก่อนอัปโหลดทุกครั้ง ย้อนกลับได้ในคลิกเดียว และหยุดการอัปโหลดหากมีผู้อื่นแก้ไข Flow ไปก่อนแล้ว',
      ],
      [
        'ปลายทางการเชื่อมต่อและการตรวจสอบ',
        'ไม่มีโฆษณา ระบบวิเคราะห์การใช้งาน หรือ Telemetry การเชื่อมต่อมีเพียงการดาวน์โหลด Runtime ทางการในครั้งแรก (พร้อมตรวจค่า Hash) และการเรียกใช้ API ทางการของ Microsoft หลังลงชื่อเข้าใช้เท่านั้น',
      ],
    ],
    footer: {
      guide: 'คู่มือการใช้งาน',
      releases: 'Release Notes',
      notices: 'Third-party Software',
      disclaimer:
        'FlowSlate เป็นเครื่องมือโอเพนซอร์สที่พัฒนาขึ้นอย่างอิสระ และไม่ใช่ผลิตภัณฑ์อย่างเป็นทางการของ Microsoft',
    },
  },
  en: {
    code: 'en',
    outSubdir: 'en',
    assetPrefix: '../assets',
    langLinks: { ja: '../', th: '../th/', en: './' },
    label: 'English',
    stageMax: '1010px',
    fontFamily: "'Segoe UI',system-ui,-apple-system,sans-serif",
    lineBreak: 'auto',
    videoUrl: 'https://github.com/user-attachments/assets/d2f71952-c2f2-4fe3-84c3-94f50df8a95d',
    guideUrl: 'https://github.com/Shiftified/flow-slate/blob/main/docs/USER-GUIDE.en.md',
    title: 'FlowSlate — Update existing Power Automate flows quickly with your AI chat',
    description:
      'A free local Windows app for updating existing Power Automate cloud flows via manual copy-paste with your company-approved AI chat. Review diffs and Before/After flow diagrams before saving.',
    h1: 'Update existing Power Automate flows quickly with the AI chat you already use',
    navAria: {
      primary: 'Page sections',
      lang: 'Language',
      footer: 'Documentation and links',
    },
    nav: {
      start: 'Quick start',
      screens: 'Screenshots',
      spec: 'IT & security',
      guide: 'User guide',
    },
    playLabel: 'Watch 1:12 walkthrough',
    videoAria: 'Product walkthrough video (1:12)',
    downloadAlt: 'Download latest version (Windows)',
    meta: ['Windows 10 / 11', 'Free (MIT License)', 'No installer or admin rights'],
    startHeading: 'Quick start',
    steps: [
      {
        title: '1. Download the ZIP',
        body: 'Save the ZIP file using the blue download button above',
      },
      {
        title: '2. Right-click and Extract All',
        selection: 'Extract All...',
        body: 'Extract into any folder on your PC (no installer needed)',
      },
      {
        titleBeforeCode: '3. Open ',
        titleAfterCode: '',
        consoleLines: ['Preparing local tools...', 'Keep this black console window open'],
        body: 'A black console window opens normally. Wait a moment and your browser opens automatically',
      },
    ],
    screensHeading: 'Screenshots',
    zoomHint: 'Zoom',
    closeLabel: 'Close',
    shots: {
      diagram: {
        tab: 'Before & After flow diagram',
        alt: 'Compare flow diagram showing added and updated actions before and after changes',
        caption:
          'Compare Before and After flow diagrams side by side to verify every added or modified step before saving.',
      },
      editor: {
        tab: 'AI chat handoff & JSON diff',
        alt: 'FlowSlate editor with AI chat prompt copy-paste workflow and inline JSON diff',
        caption:
          'Scope what can change, copy the prompt to your AI chat, and paste the reply back to inspect exact diffs.',
      },
    },
    specSummary: 'Technical details for work PCs & IT reviewers',
    specRows: [
      [
        'No installer or admin rights',
        'Runs entirely inside the extracted folder with zero Windows registry changes. Delete the folder anytime to remove it.',
      ],
      [
        'No automatic AI calls or API keys',
        'You copy and paste manually with your company-approved AI chat (such as Copilot or ChatGPT). FlowSlate never transmits flow definitions to AI services automatically.',
      ],
      [
        'Automatic backups & conflict protection',
        'Saves a local backup before every upload, supports single-click undo, and blocks overwriting if someone else updated the flow first.',
      ],
      [
        'Network destinations & verification',
        'Zero ads, analytics, or telemetry. Network access is limited to first-run official runtime downloads (hash-verified) and official Microsoft APIs after sign-in.',
      ],
    ],
    footer: {
      guide: 'User guide',
      releases: 'Release notes',
      notices: 'Third-party notices',
      disclaimer:
        'FlowSlate is an independent open-source tool and is not an official Microsoft product.',
    },
  },
};
