import { describe, expect, it } from "vitest"
import { DocxPackage, readBlocks } from "../docx-ooxml/index.js"
import { makeDocx, p, styled, table } from "../docx-ooxml/testing/make-docx.js"
import { classifyDocument, type DetectableBlock } from "./srs-detect.js"
import { makeIeeeSrsDocx, makeSrsDocx } from "./testing/srs-fixture.js"

const blocksOf = async (docx: Buffer): Promise<DetectableBlock[]> => readBlocks(await DocxPackage.load(docx))
const classify = async (docx: Buffer) => classifyDocument(await blocksOf(docx))

const h1 = (t: string) => styled("u1", t)
const h2 = (t: string) => styled("u2", t)

/** Mẫu FPT trống: chỉ heading + chữ hướng dẫn trong ngoặc. */
const emptyFptTemplate = () =>
  makeDocx({
    body: [
      p("Software Requirement Specification"),
      h1("I. Record of Changes"),
      h1("1 Product Overview"),
      p("[Describe the product and its purpose]"),
      h1("2 User Requirements"),
      h2("2.1 Actors"),
      p("[List actors]"),
      h2("2.2 Use Cases"),
      h1("3 Functional Requirements"),
      h2("3.1 System Functional Overview"),
      h1("4 Non-Functional Requirements"),
      h1("5 Requirement Appendix"),
      h2("5.5 Glossary")
    ].join("")
  })

const cv = () =>
  makeDocx({
    body: [
      p("NGUYEN VAN A"),
      p("Senior Backend Developer"),
      h1("Work Experience"),
      p("2021–2024: FPT Software - built billing services in Node.js."),
      p("2019–2021: VNG - payment gateway integration."),
      h1("Education"),
      p("FPT University, Software Engineering, GPA 3.4"),
      h1("Skills"),
      p("Node.js, TypeScript, MongoDB, Docker"),
      p("Hobbies: football, reading")
    ].join("")
  })

const invoice = () =>
  makeDocx({
    body: [
      p("HOÁ ĐƠN GIÁ TRỊ GIA TĂNG"),
      p("Đơn vị bán hàng: Công ty TNHH ABC"),
      table([
        ["STT", "Tên hàng hoá", "Đơn vị", "Số lượng", "Đơn giá", "Thành tiền"],
        ["1", "Laptop", "cái", "2", "20.000.000", "40.000.000"]
      ]),
      p("Tổng tiền hàng: 40.000.000"),
      p("Thuế GTGT 10%: 4.000.000"),
      p("Tổng tiền thanh toán: 44.000.000")
    ].join("")
  })

const testPlan = () =>
  makeDocx({
    body: [
      p("Test Plan - Lumen release 1.2"),
      h1("1. Test cases"),
      table([
        ["Test case", "Steps", "Expected result", "Actual result", "Pass/Fail"],
        ["TC-01 Login", "Enter valid credentials", "Dashboard shown", "Dashboard shown", "Pass"],
        ["TC-02 Login wrong password", "Enter wrong password", "Error shown", "", ""]
      ]),
      h1("2. Test schedule"),
      p("Regression on Monday; test suite reruns nightly.")
    ].join("")
  })

const meetingMinutes = () =>
  makeDocx({
    body: [
      p("BIÊN BẢN HỌP ngày 12/09/2026"),
      p("Thành phần tham dự: anh Nam, chị Linh, team dev"),
      p("Agenda: tiến độ sprint 4, kế hoạch demo"),
      p("Action items: Linh gửi slide trước thứ 5; Nam chốt lịch với khách."),
      p("Kết luận: dời demo sang tuần sau.")
    ].join("")
  })

const freeTextSrs = () =>
  makeDocx({
    body: [
      p("Yêu cầu phần mềm cổng cấp phép xây dựng"),
      p("Hệ thống có các tác nhân: Công dân, Cán bộ thẩm định, Lãnh đạo Sở."),
      p("Ca sử dụng chính: nộp hồ sơ (UC-01), thẩm định hồ sơ (UC-02), ký quyết định (UC-03)."),
      p("Yêu cầu phi chức năng: thời gian phản hồi dưới 3 giây, bảo mật theo chuẩn của Bộ."),
      p("Quy tắc nghiệp vụ BR-01: công trình trên 7 tầng phải có văn bản PCCC.")
    ].join("")
  })

describe("classifyDocument (FLF-331, I-1 nhận diện SRS - 0 credit)", () => {
  it("SRS theo mẫu FPT và mẫu IEEE 830 ⇒ srs, độ tin cao", async () => {
    const fpt = await classify(await makeSrsDocx())
    expect(fpt.kind).toBe("srs")
    expect(fpt.confidence).toBeGreaterThanOrEqual(0.8)
    expect(fpt.signals.some((s) => s.startsWith("heading:"))).toBe(true)

    expect((await classify(await makeSrsDocx({ numberedOnly: true }))).kind).toBe("srs")
    expect((await classify(await makeIeeeSrsDocx())).kind).toBe("srs")
  })

  it("mẫu FPT trống (chỉ heading + chữ hướng dẫn) ⇒ srs_template, vẫn được nhận", async () => {
    const res = await classify(await emptyFptTemplate())
    expect(res.kind).toBe("srs_template")
    expect(res.reasons[0]).toContain("mẫu SRS")
  })

  it("SRS không theo mẫu nào, viết văn xuôi tiếng Việt ⇒ không bị chặn (srs hoặc unknown, không bao giờ not_srs)", async () => {
    const res = await classify(await freeTextSrs())
    expect(["srs", "unknown"]).toContain(res.kind)
    expect(res.signals).toEqual(expect.arrayContaining([expect.stringMatching(/^keyword:/), expect.stringMatching(/^id:UC/)]))
  })

  it("CV, hoá đơn, test plan, biên bản họp ⇒ not_srs kèm lý do nêu loại tài liệu", async () => {
    const cases: [string, Promise<Buffer>, string][] = [
      ["cv", cv(), "hồ sơ / CV"],
      ["invoice", invoice(), "hoá đơn"],
      ["test_plan", testPlan(), "kiểm thử"],
      ["meeting", meetingMinutes(), "biên bản họp"]
    ]
    for (const [name, docx, label] of cases) {
      const res = await classify(await docx)
      expect(res.kind, name).toBe("not_srs")
      expect(res.signals, name).toContain(`against:${name}`)
      expect(res.reasons[0], name).toContain(label)
    }
  })

  it("chữ liền không cấu trúc, không từ khoá SRS ⇒ not_srs; vài đoạn có một từ khoá ⇒ unknown (không chặn)", async () => {
    const sentences = [
      "Hôm nay trời đẹp nên cả nhóm quyết định đi dã ngoại ở bán đảo Sơn Trà từ sáng sớm.",
      "Xe xuất phát lúc bảy giờ, đường ven biển vắng và gió mát, ai cũng tranh thủ chụp ảnh.",
      "Đến nơi mọi người dựng lều, chuẩn bị đồ nướng và chia nhau đi nhặt củi khô quanh bãi.",
      "Buổi trưa trời nắng gắt, nhóm nghỉ dưới tán cây và kể chuyện cũ hồi còn đi học.",
      "Chiều có mưa rào bất chợt nên phải thu dọn nhanh, nhưng không ai thấy phiền vì chuyến đi vui.",
      "Trên đường về cả nhóm ghé quán hải sản quen, gọi thêm vài món và bàn kế hoạch cho lần sau.",
      "Về tới thành phố thì trời đã tối, mọi người chia tay và hẹn tuần sau gặp lại.",
      "Ai cũng đồng ý rằng những chuyến đi ngắn như vậy giúp cả nhóm gắn bó hơn nhiều."
    ]
    const prose = await classify(await makeDocx({ body: sentences.map((x) => p(x)).join("") }))
    expect(prose.kind).toBe("not_srs")
    // Tài liệu ngắn (vài dòng) không đủ bằng chứng ⇒ unknown, không chặn
    expect((await classify(await makeDocx({ body: [p("Hôm nay trời đẹp."), p("Chúng tôi đi dã ngoại."), p("Buổi chiều về sớm.")].join("") }))).kind).toBe("unknown")

    const vague = await classify(await makeDocx({ body: [p("Ghi chú nhanh"), p("Cần thêm màn hình báo cáo cho kế toán."), p("Hỏi lại khách về quy trình duyệt.")].join("") }))
    expect(vague.kind).toBe("unknown")
    expect(vague.reasons[0]).toContain("Chưa chắc")
  })

  it("bảng use case / requirement là tín hiệu; mã UC/FR đếm theo mã khác nhau", () => {
    const blocks: DetectableBlock[] = [
      { kind: "paragraph", text: "Danh sách chức năng", level: null, rows: null },
      { kind: "table", text: "", level: null, rows: [["ID", "Use case", "Actor", "Description"], ["UC-01", "Login", "User", "…"], ["UC-02", "Logout", "User", "…"], ["UC-03", "Reset", "User", "…"]] }
    ]
    const res = classifyDocument(blocks)
    expect(res.signals).toEqual(expect.arrayContaining(["table:1", "id:UC-01,UC-02,UC-03"]))
    expect(res.kind).not.toBe("not_srs")
  })
})

describe("ô SRS của I-1 (requireSrsSignal): file đủ chữ không một tín hiệu SRS nào ⇒ not_srs dù có heading", () => {
  const notes = () =>
    makeDocx({
      body: [
        h1("Kế hoạch đi dã ngoại"),
        p("Cả nhóm thống nhất đi bán đảo Sơn Trà vào cuối tuần, xuất phát lúc bảy giờ sáng từ cổng trường."),
        p("Mỗi người tự chuẩn bị nước uống, mũ và áo mưa vì dự báo chiều có thể có mưa rào."),
        h1("Chi phí dự kiến"),
        p("Tiền xe chia đều cho mười hai người, đồ nướng do bạn Lan và bạn Minh đi chợ mua từ tối hôm trước."),
        p("Nếu còn dư sẽ dùng cho buổi liên hoan cuối kỳ, ai chưa đóng thì gửi trước thứ sáu."),
        h1("Phân công"),
        p("Hai bạn phụ trách lều trại, ba bạn lo bếp, số còn lại dọn dẹp và chụp ảnh cho cả nhóm trong suốt chuyến đi.")
      ].join("")
    })

  it("ghi chú có 3 heading thường, không từ khoá ⇒ not_srs kèm lý do; không bật cờ ⇒ hành vi cũ (unknown)", async () => {
    const blocks = await blocksOf(await notes())
    const res = classifyDocument(blocks, { requireSrsSignal: true })
    expect(res.kind).toBe("not_srs")
    expect(res.reasons[0]).toContain("Không thấy dấu hiệu tài liệu yêu cầu")
    expect(res.reasons[0]).not.toContain("—")
    expect(classifyDocument(blocks).kind).toBe("unknown")
  })

  it("có một từ khoá 'use case' ⇒ unknown (không chặn); mẫu FPT trống ⇒ srs_template; SRS thật ⇒ srs", async () => {
    const one = await blocksOf(await makeDocx({ body: [h1("Ghi chú"), p("Cần bổ sung một use case cho kế toán xem báo cáo cuối tháng, hỏi lại khách về quy trình duyệt."), p("Cả nhóm hẹn họp thứ năm để chốt danh sách việc, mỗi người chuẩn bị phần mình phụ trách trước buổi họp."), p("Ghi chú thêm: chuẩn bị máy chiếu và in tài liệu cho khách xem trong buổi gặp tới vào sáng thứ sáu.")].join("") }))
    expect(classifyDocument(one, { requireSrsSignal: true }).kind).toBe("unknown")
    expect(classifyDocument(await blocksOf(await emptyFptTemplate()), { requireSrsSignal: true }).kind).toBe("srs_template")
    expect(classifyDocument(await blocksOf(await makeSrsDocx()), { requireSrsSignal: true }).kind).toBe("srs")
  })

  it("file gần như không có chữ (SRS toàn ảnh / scan) ⇒ unknown, không chặn", async () => {
    const res = classifyDocument(await blocksOf(await makeDocx({ body: [h1("Tài liệu"), p("Xem ảnh đính kèm.")].join("") })), { requireSrsSignal: true })
    expect(res.kind).toBe("unknown")
  })
})
