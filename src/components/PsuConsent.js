import { headers } from "next/headers";

// แบนเนอร์ขอความยินยอมคุกกี้ของมหาวิทยาลัย (web-consent.psu.ac.th)
//
// siteKey มาจาก env PSU_CONSENT_SITE_KEY อ่านตอน request ไม่ใช่ตอน build จึงเปลี่ยน
// ค่าได้ด้วยการแก้ .env แล้ว restart อย่างเดียว ถ้าไม่ได้ตั้งไว้ ไม่โหลดอะไรเลย
// (เครื่อง dev ไม่ต้องมี key)
//
// ทั้งสอง <script> ต้องติด nonce ของ request นี้ ไม่งั้น CSP ใน middleware.js บล็อก
// และ API ของ consent ต้องอยู่ใน connect-src ของ CSP ตัวเดียวกัน
const CONSENT_ORIGIN = "https://web-consent.psu.ac.th";

export default async function PsuConsent() {
  const siteKey = (process.env.PSU_CONSENT_SITE_KEY || "").trim();
  if (!siteKey) return null;

  const nonce = (await headers()).get("x-nonce") || undefined;
  const config = {
    siteKey,
    language: "th",
    position: "bottom",
    primaryColor: "#3b82f6",
    managePreferences: true,
    allowEditing: true,
    editButtonPosition: "bottom-right",
    showDeletion: true,
    categories: {},
  };
  // escape "<" กันค่าใน env ปิดแท็ก </script> เอง
  const json = JSON.stringify(config).replace(/</g, "\\u003c");
  const init = `(function(){var c=${json};function go(){window.PSUConsent&&window.PSUConsent.init(c);}if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",go);}else{go();}})();`;

  return (
    <>
      <script src={`${CONSENT_ORIGIN}/static/js/psu-consent.min.js`} nonce={nonce} defer suppressHydrationWarning />
      <script nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: init }} />
    </>
  );
}
