-- scripts/sql/annual-reset.sql — ล้างข้อมูลเพื่อเริ่มปีการศึกษาใหม่
--
-- รันด้วยบัญชี fms_migrate (หรือ superuser) เท่านั้น — บัญชีที่เว็บใช้ (fms_app)
-- ลบบัตรไม่ได้โดยตั้งใจ ดู ballot-grants.sql · หน้าแอดมินจึงไม่มีปุ่มนี้ให้กด
--
--   ⚠️ สำรองฐานข้อมูลก่อนเสมอ — คำสั่งด้านล่างกู้คืนไม่ได้
--       sh scripts/backup.sh
--       (หรือ pg_dump ตามมาตรฐานของคณะ)
--
--   วิธีรัน:
--       psql "postgresql://fms_migrate:...@host:5432/fms_election" -f scripts/sql/annual-reset.sql
--
-- ตรวจก่อนรัน ว่ากำลังต่อฐานข้อมูลถูกตัว:
--       SELECT current_database();
--
-- ลำดับสำคัญ: ล้างบัตรก่อน แล้วค่อยแตะคะแนน/พรรค เพื่อไม่ให้เหลือบัตรที่ชี้ไปยัง
-- พรรคที่ถูกลบไปแล้ว

BEGIN;

-- 1. กล่องบัตร + โซ่ตรวจสอบ กลับสู่จุดเริ่มต้น
--    (บัตรของปีก่อนต้องถูกสำรองไว้แล้ว — เมื่อลบแล้วนับใหม่ไม่ได้อีก)
DELETE FROM "Ballot";
ALTER SEQUENCE "Ballot_seq_seq" RESTART WITH 1;
UPDATE "ChainHead" SET head = 'GENESIS', seq = 0 WHERE id = 1;

-- 2. คืนสิทธิ์โหวตให้ทุกคน ไม่กรองชั้นปี เพราะตัวตรวจยอดนับ isVoted ทุกคน คนที่พ้นสภาพหลังลงคะแนน
--    ถ้าค้างสถานะข้ามปี ยอดจะไม่ตรงและรับรองผลปีถัดไปไม่ผ่าน
--    ล้างธง "ทำแบบประเมินแล้ว" ด้วย แบบประเมินเป็นของแต่ละรอบ ถ้าไม่ล้าง คนที่ทำแบบประเมิน
--    ตอนซ้อมหรือปีก่อน (รวมแอดมินที่ purge-voter-data.sql ไม่ลบ) จะโหวตรอบใหม่แล้วหน้าขอบคุณ
--    ข้ามขั้นแบบประเมินไปเลย และนับชั่วโมงกิจกรรมผิด
UPDATE "User"
   SET "isVoted" = false, "votedAt" = NULL, "isFormCompleted" = false;

-- 3. คะแนนทุกพรรคกลับเป็นศูนย์
UPDATE "Candidate" SET score = 0;

-- 4. ปลดธงรับรองผลของปีก่อน (ไม่งั้นเครื่องมือตรวจสอบจะยังถือว่าคะแนนถูกล็อกอยู่)
--    พร้อมลบชื่อผู้รับรอง วันเวลา และตัวเลขที่ปักไว้ตอนรับรอง (คะแนนรายพรรค จำนวนบัตร
--    ปลายโซ่) ของปีก่อน และคืนสถานะระบบเป็นค่าเริ่มต้นของปีใหม่:
--    - "showResult" = false: เดิมสคริปต์นี้ไม่แตะสวิตช์แสดงผล มันจึงเปิดค้างจากปีก่อน
--      พอปีใหม่เปิดหีบ คะแนนสดของปีใหม่จะโชว์ให้ทุกคนเห็นตั้งแต่บัตรใบแรก
--    - "systemMode" = 'AUTO': เปิด-ปิดหีบตามวันเวลาที่ตั้งใน "ตั้งค่าทั่วไป" (เดิมค้าง ENDED)
UPDATE "SystemConfig"
   SET "globalConfig" = jsonb_set(
         COALESCE("globalConfig", '{}')::jsonb - 'certifiedAt' - 'certifiedBy' - 'certifiedByUsername'
           - 'certifiedTally' - 'certifiedBallots' - 'certifiedChainHead'
           - 'resultsRevealedAt',
         '{ballotsAnonymized}', 'false'::jsonb, true),
       "showResult" = false,
       "systemMode" = 'AUTO'
 WHERE id = 1;

-- ── ถึงตรงนี้: คะแนนศูนย์ กล่องบัตรว่าง ทุกคนโหวตใหม่ได้ แต่รายชื่อพรรคยังอยู่ ──
-- ถ้าต้องการเก็บรายชื่อพรรคปีเก่าไว้ ให้ COMMIT ตรงนี้แล้วหยุด
-- ถ้าจะเริ่มกรอกพรรคชุดใหม่ทั้งหมด ให้รันสามคำสั่งต่อไปนี้ด้วย:

-- DELETE FROM "Member";
-- DELETE FROM "Candidate";
-- INSERT INTO "Candidate" (name, number, score) VALUES ('งดออกเสียง', 0, 0);

COMMIT;

-- ตรวจผลหลังรัน (ควรได้ 0 ทั้งสามค่า แล้วตามด้วย f / AUTO / f):
--   SELECT (SELECT count(*) FROM "Ballot")                              AS ballots,
--          (SELECT count(*) FROM "User" WHERE "isVoted")                AS voted,
--          (SELECT COALESCE(sum(score),0) FROM "Candidate")             AS scores,
--          (SELECT "showResult" FROM "SystemConfig" WHERE id = 1)       AS show_result,
--          (SELECT "systemMode" FROM "SystemConfig" WHERE id = 1)       AS mode,
--          (SELECT ("globalConfig"->>'ballotsAnonymized')::boolean
--             FROM "SystemConfig" WHERE id = 1)                         AS certified;
--
-- อย่าลืมตั้งวันเวลาเลือกตั้งของปีใหม่ใน "ตั้งค่าทั่วไป" ก่อนเปิดใช้ — โหมด AUTO
-- ใช้วันเวลานั้นตัดสินว่าหีบเปิดหรือปิด
--
-- แล้วยืนยันด้วยเครื่องมือของระบบอีกชั้น:
--   npm run preflight
