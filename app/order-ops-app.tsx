"use client";

import { autoPreparationChannels } from "../worker/order-runner/auto-preparation.mjs";

import { reviewGroups, reviewReason, formatWon, workerHeartbeatView, reviewCardView, shippingFeeLabel, quantityText } from "../worker/order-runner/review-display.mjs";
import { submissionContent, approvalAmountProblem, eroumDestinationProblem } from "../worker/order-runner/order-approval.mjs";
import { analyzeDestination, centerOrderContext, RECIPIENT_MAX_LENGTH } from "../worker/order-runner/b2b-destination.mjs";
import { analyzeEcountDestination } from "../worker/order-runner/ecount-destination.mjs";
import { ECOUNT_PENDING_NOTICE, ecountVendorOf, ecountVendorFromFilename, isOpenEcountVendor, isEcountJob, ecountSubmissionBlock, ecountRecipientSource, ecountDestinationReason, buildEcountOrderView, applyEcountRowHolds } from "../worker/order-runner/ecount-orders.mjs";
import ecountProductMap from "../worker/order-runner/data/ecount-product-map.json";
import { classifyOrderRow, partitionOrderRows, isPartsOrder, PARTS_ORDER_LABEL, PARTS_ORDER_KIND } from "../worker/order-runner/order-classification.mjs";
import { inspectWorkbook, selectWorksheet, worksheetMatrix, workbookProblem, duplicateOrderFiles, type SourceWorkbook } from "../worker/order-runner/workbook-policy.mjs";
import type { Workbook } from "exceljs";
import WorkbookSheetPicker from "./workbook-sheet-picker";

import ScheduleSettingsPage from './schedule-settings-page';
import MenuOrderEditor, { type MenuOrder } from './menu-order-editor';
import { loadScheduleSettings, loadMenuOrder } from '../lib/firebase-schedule';
import { readSchedule, mergeMenuOrder, type ScheduleSettings } from '../worker/order-runner/schedule-settings.mjs';
import { applySchedule, setScheduleFailure, orderChannelGroups, normalizeChannelName, nextPreparation, scheduleLabel } from "../worker/order-runner/schedule.mjs";
import { vendorBoard, boardSummary, vendorAction, entryForJob, jobOrderDone, uploadTargetProblem, orderDraft, orderSheetRows, printableOrderHtml, manualDonePatch, manualDoneUndoPatch, manualNoOrderPatch, manualNoOrderUndoPatch, ORDER_SHEET_HEADERS, BOARD_STATUS, BOARD_STATUS_LABEL, kstParts, type BoardEntry, type BoardItem, type VendorNoOrderRecord, type VendorOrderDone } from "../worker/order-runner/vendor-board.mjs";
import { JOB_STAGES, CHANNEL_FILTERS, jobStage, jobChannelGroup, jobDeadline, preparingMinutes, isSlowPreparing, formatElapsed, groupJobsByStage } from "../worker/order-runner/job-stage.mjs";
import { rowSections, rowCounts, type RowView } from "../worker/order-runner/row-groups.mjs";
import { jobDeleteBlock, selectAllState, toggleSelectAll, deletableSelection } from "../worker/order-runner/job-selection.mjs";
import { isRecipientPurged, recipientDisplayRows, retentionSummary, RECIPIENT_PURGED_LABEL, RECIPIENT_PURGED_BLOCK, RETENTION_KEEP_LABELS, type RecipientPurge, type RetentionKeepReason } from "../worker/order-runner/recipient-retention.mjs";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BarChart3,
  Building2,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  Database,
  Download,
  FileWarning,
  FileSpreadsheet,
  History,
  KeyRound,
  ListChecks,
  Loader2,
  Map as MapIcon,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Settings,
  ShieldCheck,
  Upload,
  UserRound,
  Search,
  ArrowRight,
  Mail,
  Printer,
  MessageCircle,
  ExternalLink,
  Copy,
  Undo2,
  Globe,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createOrderJob, getOrderJob, listOrderJobs, listVendorNoOrders, updateOrderJob, updateOrderOpsPaths, excludeCenterRow, deleteOrderJob, deleteOrderJobs, getWorkerStatus, getRetentionStatus, listCenterQueue, type RetentionStatus } from "@/lib/firebase-order-ops";
import { currentActor } from "@/lib/firebase-auth";
import { getLoginStop, resumeLoginStop, type LoginStop } from "@/lib/firebase-order-ops";
import InventoryRegistrationPage from "./inventory-registration-page";
import CenterOrderQueue from "./center-order-queue";
import ImsMailPage from "./ims-mail-page";

type OrderRow = {
  centerQueueId?: string;
  sourceLineNo?: number;
  sourceFile?: string;
  orderKind?: string;
  supplier?: string;
  supplierEvidence?: string;
  recipientSource?: string;
  centerOrder?: boolean;
  centerOrderEvidence?: string[];
  destination?: string;
  normalizationNotes?: string[];
  postcodeSearchResponse?: unknown;
  sourceSheet: string;
  lineNo: number;
  sourceSystem: string;
  orderId: string;
  category: string;
  productName: string;
  option: string;
  quantity: string;
  expectedPrice: string;
  customerName: string;
  recipientName: string;
  recipientPhone: string;
  zipcode: string;
  address: string;
  addressDetail: string;
  memo: string;
  status: "READY" | "HOLD" | "FAILED";
  reason: string;
};

type Job = {
  recipientPurge?: RecipientPurge;
  orderKind?: string;
  scheduleKey?: string | null;
  vendorOrderDone?: VendorOrderDone | null;
  selectedSheet?: string;
  sourceWorkbook?: SourceWorkbook;
  // 이카운트 발주서에서 부품 주문 작업으로 따로 저장된 원본 행 번호. 있으면 주문서 전체가 보류다.
  ecountSplitRows?: number[] | null;
  scheduledPreparation?: { runAt: string; receiptDeadlineAt: string; method: string } | null;
  id: string;
  filename: string;
  sourceSystem: string;
  status: string;
  totalRows: number;
  readyRows: number;
  holdRows: number;
  failedRows: number;
  createdByName: string;
  createdByEmail: string;
  updatedByName: string;
  updatedByEmail: string;
  createdAt: string;
  updatedAt: string;
  executionMode?: "PREPARE" | "SUBMIT";
  rows?: OrderRow[];
  auditLogs?: AuditLog[] | Record<string, AuditLog>;
  report?: {
    workerId: string;
    startedAt: string;
    finishedAt: string;
    totalRows: number;
    successRows: number;
    failedRows: number;
    holdRows: number;
    shippingNoticeRows?: number;
    reviewState: "WAITING_FOR_DASHBOARD" | "BLOCKED" | "COMPLETED";
    canSubmit: boolean;
    transport?: "HTTP" | "Playwright";
    submittedRows?: number;
    details: Array<{
      lineNo: number;
      status: "READY" | "FAILED" | "HOLD";
      reason: string;
      reviewNotes?: string[];
      productId?: string;
      unitPrice?: number;
      quantity?: number;
      shippingFee?: number;
      totalPrice?: number;
      shippingNotes?: string[];
      orderNumber?: string;
      submittedAt?: string;
      vendor?: string;
      orderGroup?: number;
      addressMode?: string;
      submissionReady?: boolean;
      submissionState?: string;
      optionName?: string;
      postcodeDecision?: string;
    }>;
  };
  lastReport?: Job['report'];
  dashboardReview?: {
    state: "QUEUED" | "WAITING_FOR_DASHBOARD" | "BLOCKED" | "ACCEPTED" | "ON_HOLD" | "FINAL_SUBMISSION_APPROVED" | "COMPLETED";
    required: boolean;
    finalSubmissionApproved: boolean;
    updatedAt: string;
    reviewedByName?: string;
    reviewedByEmail?: string;
    decision?: "ACCEPTED" | "ON_HOLD";
    note?: string;
    finalSubmissionApprovedAt?: string;
    submissionRequestId?: string;
    approvalProof?: string;
    contentApprovalProof?: string;
    reviewedFromStatus?: string;
  };
  dashboardApproval?: {
    approved: boolean;
    approvedBy: string;
    approvedAt: string;
    scope: "PREPARE" | "SUBMIT";
  };
};

type UploadTarget = { key: string; channel: string; vendor: string; method: string };

type AuditLog = {
  id: string;
  jobId: string;
  action: string;
  actorName: string;
  actorEmail: string;
  detail: string;
  createdAt: string;
};

type CalendarDay = {
  key: string;
  label: number;
  inMonth: boolean;
  isToday: boolean;
  jobs: Job[];
};

type PageMode =
  | "schedule"
  | "ims-mail"
  | "center-queue"
  | "overview"
  | "orders"
  | "inventory"
  | "calendar"
  | "channels"
  | "mapping"
  | "exceptions"
  | "runs"
  | "reports"
  | "membership"
  | "settings";

const requiredColumns = [
  "category",
  "product_name",
  "quantity",
  "customer_name",
  "recipient_name",
  "recipient_phone",
  "address",
];

const sampleOrderRows = [
  {
    source_system: "이로움",
    order_id: "TEST-001",
    category: "급여판매",
    product_name: "Handy",
    option: "",
    quantity: 1,
    expected_price: 108000,
    customer_name: "우리케어",
    recipient_name: "홍길동",
    recipient_phone: "010-0000-0000",
    zipcode: "12345",
    address: "서울시 금천구 서부샛길 606",
    address_detail: "101호",
    memo: "샘플",
  },
];

const appSections: {
  id: PageMode;
  label: string;
  description: string;
  icon: React.ReactNode;
  hidden?: true; // 왼쪽 메뉴에서만 숨긴다(사용자 지시 12-28). 화면과 다른 화면의 연결은 남아 있어 지우면 다시 보인다.
}[] = [
  { id: "ims-mail", label: "IMS 메일 발주", description: "업체별 초안 검토와 시험 발송", icon: <Mail className="h-4 w-4" /> },
  { id: "overview", label: "통합 현황", description: "전체 주문 흐름", icon: <BarChart3 className="h-4 w-4" /> },
  { id: "orders", label: "주문 접수", description: "파일 업로드와 검증", icon: <ListChecks className="h-4 w-4" /> },
  { id: "center-queue", label: "센터 발주 대기열", description: "센터 발주 업로드와 대기열 확인(자동 합치기 꺼짐)", icon: <Building2 className="h-4 w-4" />, hidden: true },
  { id: "inventory", label: "입출고 등록", description: "명세서 검수 후 마지막 단계", icon: <ClipboardList className="h-4 w-4" />, hidden: true },
  { id: "schedule", label: "시간표", description: "직배 발주 시간표 편집", icon: <CalendarDays className="h-4 w-4" /> },
  { id: "calendar", label: "전체 일정", description: "일정과 기록", icon: <CalendarDays className="h-4 w-4" /> },
  { id: "channels", label: "채널/ERP", description: "사이트와 ERP 연결", icon: <Building2 className="h-4 w-4" />, hidden: true },
  { id: "mapping", label: "상품 매핑", description: "상품명과 코드 정리", icon: <MapIcon className="h-4 w-4" />, hidden: true },
  { id: "exceptions", label: "예외 처리", description: "실패와 보류 큐", icon: <FileWarning className="h-4 w-4" />, hidden: true },
  { id: "runs", label: "실행 기록", description: "자동화 실행 로그", icon: <History className="h-4 w-4" /> },
  { id: "reports", label: "리포트", description: "성과와 다운로드", icon: <Database className="h-4 w-4" /> },
  { id: "membership", label: "회원/로그인", description: "가입과 권한", icon: <UserRound className="h-4 w-4" />, hidden: true },
  { id: "settings", label: "관리자 설정", description: "승인과 기준값", icon: <Settings className="h-4 w-4" />, hidden: true },
];

const menuSections = appSections.filter((section) => !section.hidden);

function normalizeHeader(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, "_");
}

const thkcHeaderAliases: Record<string, string> = {
  주문번호: "order_id",
  납품처: "destination",
  출고처: "destination",
  납품처전화번호: "recipient_phone",
  출고처전화번호: "recipient_phone",
  품명: "product_name",
  품목: "product_name",
  주문수량: "quantity",
  "비고(내역)": "memo",
  "비고(업체)": "memo",
};

function workbookText(value: unknown) {
  return value == null ? "" : String(value).normalize("NFKC").replace(/\s+/g, " ").trim();
}

function compactHeader(value: unknown) {
  return workbookText(value).replace(/\s+/g, "");
}

function splitThkcProduct(value: string) {
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === "(") depth += 1;
    else if (character === ")" && depth > 0) depth -= 1;
    else if (character === "/" && depth === 0) {
      return { productName: value.slice(0, index).trim(), option: value.slice(index + 1).trim() };
    }
  }
  const compactOption = value.match(/^(DA-006)\((초록|회색)\)$/);
  if (compactOption) return { productName: compactOption[1], option: compactOption[2] };
  return { productName: value, option: "" };
}

function parseGenericWorkbookRows(matrix: unknown[][]) {
  const headerIndex = matrix.slice(0, 25).findIndex((row) => {
    const headers = row.map((value) => normalizeHeader(workbookText(value)));
    return headers.includes("order_id") && headers.includes("product_name") && headers.includes("quantity");
  });
  if (headerIndex < 0) return [];
  const headers = matrix[headerIndex].map((value) => normalizeHeader(workbookText(value)));
  return matrix
    .slice(headerIndex + 1)
    .map((row, index) => ({
      ...Object.fromEntries(headers.map((header, column) => [header, workbookText(row[column])])),
      __line_no: headerIndex + index + 2,
    }))
    .filter((row) => Object.entries(row).some(([key, value]) => key !== "__line_no" && workbookText(value)));
}

function parseThkcWorkbookRows(matrix: unknown[][], vendor = "eroum", filename = "", ecountVendor: string | null = null) {
  const headerBlocks = new Map<number, Record<string, number>>();
  matrix.slice(0, 25).forEach((row, rowIndex) => {
    const mapping: Record<string, number> = {};
    row.forEach((value, column) => {
      const canonical = thkcHeaderAliases[compactHeader(value)];
      if (canonical) mapping[canonical] = column;
    });
    if (["destination", "recipient_phone", "product_name", "quantity"].every((key) => mapping[key] != null)) {
      headerBlocks.set(rowIndex, mapping);
    }
  });
  if (headerBlocks.size === 0) return [];

  const parsed: Array<Record<string, unknown>> = [];
  let activeMapping: Record<string, number> | null = null;
  matrix.forEach((row, rowIndex) => {
    const nextMapping = headerBlocks.get(rowIndex);
    if (nextMapping) {
      activeMapping = nextMapping;
      return;
    }
    if (!activeMapping) return;
    const value = (key: string) => workbookText(row[activeMapping?.[key] ?? -1]);
    const orderId = value("order_id");
    const destination = String(row[activeMapping["destination"]] ?? "");
    const phone = value("recipient_phone");
    const product = value("product_name");
    const quantity = value("quantity");
    const memo = value("memo");
    if (![orderId, destination, phone, product, quantity].some(Boolean)) return;
    // 이카운트 업체(명성실버케어)는 전용 수취인 해석을 쓴다. 보필·이로움 경로는 그대로다.
    const destinationAnalysis = ecountVendor
      ? analyzeEcountDestination(destination, ecountVendor, { filename, memo })
      : analyzeDestination(destination, vendor, { filename, memo });
    const parsedDestination = destinationAnalysis.status === "READY" ? destinationAnalysis : null;
    const splitProduct = splitThkcProduct(product);
    parsed.push({
      __line_no: rowIndex + 1,
      source_system: ecountVendor ?? (vendor === "bofeel" ? "보필" : "이로움"),
      order_id: orderId,
      category: "급여판매",
      product_name: splitProduct.productName,
      option: splitProduct.option,
      quantity,
      expected_price: "",
      customer_name: ecountVendor ?? (vendor === "bofeel" ? "보필" : "티에이치케이컴퍼니"),
      recipient_name: parsedDestination?.name ?? "",
      recipient_phone: phone,
      zipcode: "",
      address: parsedDestination?.address ?? destination,
      __destination_original: destination,
      __destination_normalization_notes: destinationAnalysis.normalizationNotes,
      __destination_hold_reason: ecountVendor ? ecountDestinationReason(destinationAnalysis) : destinationAnalysis.reason,
      __recipient_source: ecountVendor ? ecountRecipientSource(destinationAnalysis) : destinationAnalysis.recipientSource,
      __center_order: destinationAnalysis.centerOrder,
      __center_order_evidence: destinationAnalysis.centerOrderEvidence,
      address_detail: "",
      memo,
    });
  });
  return parsed;
}

// "구매 주문발주" 양식: 납품처는 수취인 이름만, 주소는 "(우편번호) 주소", 상품명은 "품명 / 옵션" 표기다.
// 이름이 확실하지 않은 행은 추측하지 않고 HOLD로 보류한다.
const purchaseOrderHeaderAliases: Record<string, string> = {
  주문일: "order_date",
  주문번호: "order_id",
  납품처: "destination",
  납품처연락처: "recipient_phone",
  주소: "address",
  상품명: "product_name",
  옵션: "option",
  수량: "quantity",
  메모: "memo",
};

function parseOrderPurchaseWorkbookRows(matrix: unknown[][], vendor = "eroum", ecountVendor: string | null = null) {
  const requiredKeys = ["order_id", "destination", "recipient_phone", "address", "product_name", "quantity"];
  let headerIndex = -1;
  let mapping: Record<string, number> = {};
  matrix.slice(0, 25).some((row, rowIndex) => {
    const found: Record<string, number> = {};
    row.forEach((value, column) => {
      const canonical = purchaseOrderHeaderAliases[compactHeader(value)];
      if (canonical && found[canonical] == null) found[canonical] = column;
    });
    if (requiredKeys.every((key) => found[key] != null)) {
      headerIndex = rowIndex;
      mapping = found;
      return true;
    }
    return false;
  });
  if (headerIndex < 0) return [];

  const parsed: Array<Record<string, unknown>> = [];
  matrix.slice(headerIndex + 1).forEach((row, index) => {
    const value = (key: string) => (mapping[key] == null ? "" : workbookText(row[mapping[key]]));
    if (![...requiredKeys, "option", "order_date", "memo"].some((key) => value(key))) return;
    const destination = value("destination");
    const rawAddress = value("address");
    const addressMatch = /^\((\d{5})\)\s*(.+)$/.exec(rawAddress);
    const splitProduct = splitThkcProduct(value("product_name"));
    const optionCell = value("option");
    let holdReason = "";
    if (!destination) holdReason = "수취인 없음";
    // 괄호·쉼표 등이 있어도 납품처 칸 글자 그대로 수취인으로 쓴다(사용자 지시 12-08).
    // 이 양식의 납품처 이름에 들어간 센터·지사(복지용구센터 등)는 일반 수취인이다. 보류하지 않는다(사용자 지시 12-08).
    else if (vendor === "bofeel" && destination.length > RECIPIENT_MAX_LENGTH.bofeel) holdReason = `수취인 길이가 사이트 제한 ${RECIPIENT_MAX_LENGTH.bofeel}자를 초과함`;
    else if (!rawAddress) holdReason = "주소 없음";
    if (optionCell && splitProduct.option && optionCell !== splitProduct.option && !holdReason) {
      holdReason = "상품명의 옵션과 옵션 열이 달라 확정할 수 없음";
    }
    parsed.push({
      __line_no: headerIndex + index + 2,
      source_system: ecountVendor ?? (vendor === "bofeel" ? "보필" : "이로움"),
      order_id: value("order_id"),
      order_date: value("order_date"),
      category: "급여판매",
      product_name: splitProduct.productName,
      option: optionCell || splitProduct.option,
      quantity: value("quantity"),
      expected_price: "",
      customer_name: ecountVendor ?? (vendor === "bofeel" ? "보필" : "티에이치케이컴퍼니"),
      recipient_name: destination,
      recipient_phone: value("recipient_phone"),
      zipcode: addressMatch ? addressMatch[1] : "",
      address: addressMatch ? addressMatch[2].trim() : rawAddress,
      __destination_original: destination,
      __destination_normalization_notes: [],
      __destination_hold_reason: holdReason,
      __recipient_source: ecountVendor ? ecountRecipientSource({}, { structured: true }) : "납품처 수취인",
      __center_order: false,
      __center_order_evidence: [],
      address_detail: "",
      memo: value("memo"),
    });
  });
  return parsed;
}

async function loadXlsx(file: File) {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  const bytes = await file.arrayBuffer();
  await workbook.xlsx.load(bytes);
  return workbook;
}

function parseXlsx(workbook: Workbook, filename: string, selectedSheet: string, target: UploadTarget | null = null) {
  const sheet = selectWorksheet(workbook, selectedSheet);
  const matrix = worksheetMatrix(sheet);
  // 업체 카드에서 올린 파일은 그 업체로 확정한다. 파일명 추정보다 사람이 고른 업체가 우선이다.
  const destinationVendor = target ? (target.channel === "보필" ? "bofeel" : "eroum") : /보필/.test(filename) ? "bofeel" : "eroum";
  // 이카운트 업체는 업체 카드로 올린 파일은 카드가 정한 업체, 그 밖에는 파일명으로 판별한다(화면에 열린 업체만).
  const ecountVendor = target ? (isOpenEcountVendor(target.channel) ? ecountVendorOf(target.channel) : null) : ecountVendorFromFilename(filename);
  const thkcRows = parseThkcWorkbookRows(matrix, destinationVendor, filename, ecountVendor);
  const structured = thkcRows.length ? thkcRows : parseOrderPurchaseWorkbookRows(matrix, destinationVendor, ecountVendor);
  const generic = structured.length ? [] : parseGenericWorkbookRows(matrix);
  if (target) {
    const other = generic.map((row) => normalizeChannelName(cell(row, "source_system") || cell(row, "site") || cell(row, "erp"))).find((channel) => channel && channel !== target.channel);
    if (other) throw new Error(`발주서의 업체(${other})가 선택한 업체(${target.channel})와 다릅니다. 업체를 확인해 주세요.`);
  }
  const parsed = (structured.length ? structured : generic).map((row) => target ? { ...row, source_system: target.channel } : row);
  if (!parsed.length) {
    throw new Error("지원되는 주문 열을 찾지 못했습니다. THKC 발주서 또는 주문 엑셀 양식을 확인해 주세요.");
  }
  if (parsed.length > 5000) throw new Error("한 파일에서 처리할 수 있는 주문은 최대 5,000건입니다.");
  return parsed.map((row: Record<string, unknown>) => {
    // 일반 열 양식도 같은 센터 예외·원문 보존 규칙을 적용한다.
    const analysis = row.__destination_original === undefined && row.destination !== undefined ?
      analyzeDestination(String(row.destination), destinationVendor, { filename, memo: String(row.memo ?? "") }) : null;
    const center = centerOrderContext({ filename, memo: String(row.memo ?? "") });
    if (!analysis && row.__destination_original === undefined && !String(row.recipient_name ?? "").trim() && center.centerOrder) {
      row = { ...row, recipient_name: center.centerName, __recipient_source: center.recipientSource,
        __destination_hold_reason: center.centerName ? "" : center.centerNameReason };
    }
    return { ...row, __center_order: center.centerOrder, __center_order_evidence: center.centerOrderEvidence,
      ...(analysis ? { __destination_original: analysis.originalDestination,
      __destination_hold_reason: analysis.reason, __destination_normalization_notes: analysis.normalizationNotes,
      recipient_name: analysis.name, address: analysis.address, __center_order: analysis.centerOrder,
      __center_order_evidence: analysis.centerOrderEvidence, __recipient_source: analysis.recipientSource } : {}), source_sheet: sheet.name, source_file: filename };
  });
}

function cell(row: Record<string, unknown>, key: string) {
  const value = row[key];
  return value == null ? "" : String(value).trim();
}

function validateOrder(raw: Record<string, unknown>, index: number): OrderRow {
  const destinationHold = cell(raw, "__destination_hold_reason");
  const centerOrder = Boolean(raw.__center_order);
  const classification = classifyOrderRow({ productName: cell(raw, "product_name") });
  const missing = requiredColumns.filter((column) => !cell(raw, column) && !((destinationHold || centerOrder) && column === "recipient_name"));
  const reasons: string[] = destinationHold ? [destinationHold] : [];
  if (missing.length) reasons.push(`필수값 누락: ${missing.join(", ")}`);

  const quantity = cell(raw, "quantity");
  const parsedQuantity = Number(quantity);
  if (!quantity || !Number.isFinite(parsedQuantity) || parsedQuantity <= 0) {
    reasons.push("수량 확인 필요");
  }

  const phone = cell(raw, "recipient_phone");
  if (phone && !/\d{2,3}-?\d{3,4}-?\d{4}/.test(phone)) {
    reasons.push("수취인 연락처 형식 확인 필요");
  }

  const address = cell(raw, "address");
  if (address && address.length < 6) reasons.push("배송지 주소가 너무 짧음");

  const category = cell(raw, "category");
  if (
    category &&
    ![
      "급여판매",
      "급여상품(판매)",
      "판매",
      "급여대여",
      "급여상품(대여)",
      "대여",
      "비급여",
      "비급여상품",
    ].includes(category)
  ) {
    reasons.push("상품 구분 확인 필요");
  }

  const expectedPrice = cell(raw, "expected_price");
  if (expectedPrice && !/^[0-9,]+$/.test(expectedPrice.replace(/원/g, ""))) {
    reasons.push("예상가 형식 확인 필요");
  }

  return {
    ...classification,
    sourceFile: cell(raw, "source_file"),
    recipientSource: String(raw.__recipient_source ?? ""),
    centerOrder,
    centerOrderEvidence: (raw.__center_order_evidence ?? []) as string[],
    ...(raw.__destination_original !== undefined ? {
      destination: String(raw.__destination_original),
      normalizationNotes: raw.__destination_normalization_notes as string[],
    } : {}),
    sourceSheet: cell(raw, "source_sheet"),
    lineNo: Number(cell(raw, "__line_no")) || index + 2,
    sourceSystem: normalizeChannelName(cell(raw, "source_system") || cell(raw, "site") || cell(raw, "erp") || "미지정"),
    orderId: cell(raw, "order_id"),
    category,
    productName: cell(raw, "product_name"),
    option: cell(raw, "option") || cell(raw, "color") || cell(raw, "색상") || cell(raw, "옵션"),
    quantity,
    expectedPrice,
    customerName: cell(raw, "customer_name"),
    recipientName: cell(raw, "recipient_name"),
    recipientPhone: phone,
    zipcode: cell(raw, "zipcode"),
    address,
    addressDetail: cell(raw, "address_detail"),
    memo: cell(raw, "memo"),
    status: classification.partsOrder || destinationHold ? "HOLD" : reasons.length ? "FAILED" : "READY",
    reason: [classification.partsOrder ? PARTS_ORDER_LABEL : "", ...reasons].filter(Boolean).join("; "),
  };
}

function statusLabel(status: string) {
  if (status === "READY") return "검증 완료";
  if (status === "HOLD") return "보류";
  if (status === "FAILED") return "실패";
  if (status === "QUEUED") return "실행 대기";
  if (status === "RUNNING") return "회사 PC 처리 중";
  if (status === "AWAITING_REVIEW") return "운영자 검토 대기";
  if (status === "REVIEWED") return "검토 완료";
  if (status === "SUBMIT_QUEUED") return "최종 제출 대기";
  if (status === "COMPLETED") return "완료";
  return status;
}

function statusClass(status: string) {
  if (status === "READY") return "border-[#d5dae1] bg-slate-100 text-slate-700";
  if (["QUEUED", "RUNNING"].includes(status)) return "border-orange-200 bg-orange-50 text-orange-800";
  if (["AWAITING_REVIEW", "REVIEWED", "SUBMIT_QUEUED"].includes(status)) return "border-blue-200 bg-blue-50 text-blue-800";
  if (["HOLD", "FAILED"].includes(status)) return "border-red-200 bg-red-50 text-red-800";
  if (status === "COMPLETED") return "border-green-200 bg-green-50 text-green-800";
  return "border-[#d5dae1] bg-slate-100 text-slate-700";
}

function workerLabel(job: Job) {
  return job.updatedByName || job.createdByName || "로그 없음";
}

function downloadCsv(rows: OrderRow[], filename: string) {
  const headers = [
    "line_no",
    "source_system",
    "order_id",
    "status",
    "reason",
    "category",
    "product_name",
    "option",
    "quantity",
    "expected_price",
    "customer_name",
    "recipient_name",
    "recipient_phone",
    "zipcode",
    "address",
    "address_detail",
    "memo",
  ];
  const body = rows.map((row) =>
    [
      row.lineNo,
      row.sourceSystem,
      row.orderId,
      row.status,
      row.reason,
      row.category,
      row.productName,
      row.option,
      row.quantity,
      row.expectedPrice,
      row.customerName,
      row.recipientName,
      row.recipientPhone,
      row.zipcode,
      row.address,
      row.addressDetail,
      row.memo,
    ]
      .map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`)
      .join(","),
  );
  const blob = new Blob([`\uFEFF${headers.join(",")}\n${body.join("\n")}`], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename.replace(/\.[^.]+$/, "") + "_report.csv";
  link.click();
  URL.revokeObjectURL(url);
}

async function downloadSample() {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("주문");
  const headers = Object.keys(sampleOrderRows[0]);
  worksheet.columns = headers.map((header) => ({ header, key: header, width: 18 }));
  worksheet.addRows(sampleOrderRows);
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer as BlobPart], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "eroumcare_order_sample.xlsx";
  link.click();
  URL.revokeObjectURL(url);
}

const channelPlans = [
  { name: "이로움", type: "B2B몰", status: "연결 준비", rule: "급여/비급여 상품 검색, 장바구니 전 승인" },
  { name: "케어맥스", type: "B2B몰", status: "대기", rule: "상품코드 우선 매칭, 품절 시 보류" },
  { name: "Amaranth ERP", type: "ERP", status: "대기", rule: "거래처/품목/창고 코드 검증 후 전표 생성" },
  { name: "수기 발주", type: "내부", status: "운영", rule: "엑셀 업로드 후 담당자 승인" },
];

const mappingExamples = [
  { source: "Handy", canonical: "성인용보행기 Handy", code: "M06091147601", status: "확정" },
  { source: "APT-106", canonical: "목욕의자 APT-106", code: "미등록", status: "확인 필요" },
  { source: "안심버선", canonical: "미끄럼방지양말 안심버선", code: "M0303", status: "후보 2개" },
];

const runSteps = [
  "파일 접수",
  "필수값 검증",
  "상품/거래처 매핑",
  "사이트별 재고·가격 확인",
  "장바구니 또는 ERP 입력",
  "사용자 승인",
  "주문번호/전표번호 수집",
  "리포트 발행",
];

const membershipRoles = [
  { role: "최고 관리자", scope: "전체 채널, 회원 승인, 실행 정책 변경", users: "1명", risk: "모든 변경 감사 기록" },
  { role: "주문 운영자", scope: "주문 업로드, 검증, 보류 처리", users: "3명", risk: "주문 확정 승인 불가" },
  { role: "승인 담당자", scope: "주문 확정, ERP 전표 등록 승인", users: "2명", risk: "본인 업로드 건 승인 제한" },
  { role: "조회 전용", scope: "일정, 실행 기록, 리포트 열람", users: "5명", risk: "다운로드 권한 별도 부여" },
];

const authRoadmap = [
  { title: "1단계", text: "현재처럼 사이트는 비공개로 두고, 회원/역할 정책을 먼저 정리합니다." },
  { title: "2단계", text: "초대 기반 회원가입, 이메일 인증, 관리자 승인 대기 화면을 붙입니다." },
  { title: "3단계", text: "주문 실행, 리포트 다운로드, 채널 설정 같은 위험 작업을 역할별로 차단합니다." },
  { title: "4단계", text: "로그인 실패, 세션 만료, 권한 변경, 주문 승인 이력을 감사 로그로 남깁니다." },
];

const pendingMembers = [
  { name: "김민지", email: "minji@example.com", request: "주문 운영자", status: "승인 대기" },
  { name: "박준호", email: "junho@example.com", request: "조회 전용", status: "추가 확인" },
  { name: "ERP 담당", email: "erp@example.com", request: "승인 담당자", status: "승인 대기" },
];

const adminCards = [
  { title: "회원 승인", text: "신규 가입, 초대 요청, 휴면 해제 요청을 승인하거나 반려합니다." },
  { title: "권한 변경", text: "업로드, 보류 수정, 실행 승인, 리포트 다운로드 권한을 역할별로 관리합니다." },
  { title: "채널 설정", text: "B2B몰과 ERP의 로그인 방식, 주문 단계, 승인 전 멈춤 지점을 정합니다." },
  { title: "상품 매핑", text: "원본 상품명, 표준 상품명, ERP 품목코드, 가격 허용 범위를 관리합니다." },
  { title: "승인 정책", text: "주문 확정, 결제, ERP 전표 등록처럼 외부 변경이 생기는 작업의 승인 단계를 관리합니다." },
  { title: "감사 로그", text: "누가 설정을 바꿨는지, 누가 주문을 처리했는지 장부처럼 남깁니다." },
];

const approvalPolicies = [
  { step: "엑셀 업로드", owner: "주문 운영자", approval: "불필요", log: "접수자 기록" },
  { step: "보류 사유 수정", owner: "주문 운영자", approval: "불필요", log: "수정자 기록" },
  { step: "B2B몰 장바구니 입력", owner: "승인 담당자", approval: "필요", log: "승인자 기록" },
  { step: "주문 확정/결제", owner: "최고 관리자", approval: "필수", log: "승인자와 처리자 기록" },
  { step: "ERP 전표 등록", owner: "승인 담당자", approval: "필수", log: "전표번호와 처리자 기록" },
];

function toDateKey(value: Date | string) {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function buildCalendarDays(monthDate: Date, jobs: Job[]) {
  const first = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1);
  const start = new Date(first);
  start.setDate(first.getDate() - first.getDay());
  const todayKey = toDateKey(new Date());
  const jobsByDate = new Map<string, Job[]>();
  jobs.forEach((job) => {
    const key = toDateKey(job.createdAt);
    if (!key) return;
    jobsByDate.set(key, [...(jobsByDate.get(key) ?? []), job]);
  });

  return Array.from({ length: 42 }, (_, index): CalendarDay => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const key = toDateKey(date);
    return {
      key,
      label: date.getDate(),
      inMonth: date.getMonth() === monthDate.getMonth(),
      isToday: key === todayKey,
      jobs: jobsByDate.get(key) ?? [],
    };
  });
}

// A 클린 라이트 색감의 단계 배지. 주황=준비 중, 파랑=검토·확정, 빨강=보류·실패, 회색=대기, 초록=완료.
const STAGE_TONE: Record<string, { badge: string; dot: string; column: string }> = {
  WAITING: { badge: "border-[#d5dae1] bg-slate-100 text-slate-700", dot: "bg-slate-400", column: "대기" },
  PREPARING: { badge: "border-orange-200 bg-orange-50 text-orange-800", dot: "bg-orange-500", column: "준비 중" },
  REVIEW: { badge: "border-blue-200 bg-blue-50 text-blue-800", dot: "bg-blue-600", column: "검토" },
  CONFIRM: { badge: "border-blue-200 bg-blue-50 text-blue-800", dot: "bg-blue-600", column: "확정" },
  DONE: { badge: "border-green-200 bg-green-50 text-green-800", dot: "bg-green-600", column: "완료" },
};

function KanbanCard({ job, now, onOpenJob, onOpenRuns }: { job: Job; now: Date; onOpenJob: (id: string) => void; onOpenRuns?: () => void }) {
  const { stage, problem } = jobStage(job);
  const tone = problem ? { badge: "border-red-200 bg-red-50 text-red-800", dot: "bg-red-600" } : STAGE_TONE[stage];
  const deadline = jobDeadline(job);
  const minutes = preparingMinutes(job, now);
  const slow = isSlowPreparing(job, now);
  return (
    <article className={`rounded-2xl border bg-white shadow-sm transition hover:shadow-md ${problem ? "border-red-300" : "border-[#d5dae1]"}`}>
      <button type="button" aria-label={`${job.filename} 상세 열기`} onClick={() => onOpenJob(job.id)} className="block w-full rounded-2xl p-3 text-left">
        <span className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-600">{job.sourceSystem || "미지정"} · {jobChannelGroup(job)}</span>
          <ArrowRight className="h-4 w-4 text-slate-600" />
        </span>
        <span className="mt-2 line-clamp-2 block break-all text-sm font-bold leading-6 text-slate-900">{job.filename}</span>
        <span className="mt-2 flex items-center justify-between gap-2">
          <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-bold ${tone.badge}`}><span className={`h-1.5 w-1.5 rounded-full ${tone.dot}`} />{statusLabel(job.status)}</span>
          <span className="text-lg font-black tracking-tight text-slate-900">{job.totalRows}<span className="ml-0.5 text-xs font-semibold text-slate-600">건</span></span>
        </span>
        <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[15px] font-medium tabular-nums text-slate-600">
          {deadline ? <span className="font-semibold text-slate-800">마감 {deadline}</span> : <span>마감 미정</span>}
          <span>{formatDateTime(job.updatedAt)}</span>
        </span>
        {problem ? <span className="mt-2 block text-xs font-semibold text-red-700">확인 필요 {(job.holdRows ?? 0) + (job.failedRows ?? 0)}행 · 눌러서 사유를 확인하세요</span> : null}
        {minutes !== null ? <span className={`mt-2 block text-xs font-semibold ${slow ? "text-orange-800" : "text-slate-600"}`}>{formatElapsed(minutes)}</span> : null}
      </button>
      {slow ? (
        <div className="flex flex-col items-start gap-2 rounded-b-2xl border-t border-orange-100 bg-orange-50 px-4 py-3 text-xs leading-5 text-orange-900">
          <span className="break-keep">금액 확인이 오래 걸리고 있습니다. 회사 PC가 켜져 있는지와 실행 기록의 진행 상황을 확인하세요.</span>
          {onOpenRuns ? <button type="button" onClick={onOpenRuns} className="rounded-full border border-orange-300 bg-white px-3 py-1.5 font-bold text-orange-800 hover:bg-orange-100">실행 기록 보기</button> : null}
        </div>
      ) : null}
    </article>
  );
}

// 오늘 작업을 단계별 열로 보여 주는 칸반 보드. 화면 구성만 다루며 상태 전환·승인 흐름은 상세 화면의 기존 동작을 쓴다.
function OverviewPage({ jobs, noOrders, onOpenJob, onOpenInventory, onSelectVendor, onToggleNoOrder, onOpenRuns, onOpenCenterQueue, onJobsChanged }: { jobs: Job[]; noOrders?: VendorNoOrderRecord[]; onOpenJob: (id: string) => void; onOpenInventory: () => void; onSelectVendor: (key: string) => void; onToggleNoOrder?: (item: BoardItem<Job>) => void; onOpenRuns?: () => void; onOpenCenterQueue?: () => void; onJobsChanged?: () => Promise<void> }) {
  const [channelFilter, setChannelFilter] = useState("전체");
  const now = new Date();
  const grouped = groupJobsByStage(jobs, channelFilter, now);
  return (
    <div className="space-y-4">
      <section aria-label="작업 단계 보드" className="space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="text-xl font-black tracking-tight">오늘 작업 단계</h2>
            <p className="mt-1 text-sm text-slate-600">보필은 업로드 후 자동 금액 확인 → 주문하기, 2단계로 진행합니다. 카드를 누르면 결과 확인과 주문 승인을 할 수 있습니다.</p>
          </div>
          <div role="group" aria-label="채널 필터" className="flex flex-wrap gap-2">
            {CHANNEL_FILTERS.map((name) => (
              <button key={name} type="button" aria-pressed={channelFilter === name} onClick={() => setChannelFilter(name)} className={`rounded-full border px-4 py-2 text-sm font-bold transition ${channelFilter === name ? "border-blue-600 bg-blue-600 text-white" : "border-[#d5dae1] bg-white text-slate-700 hover:border-blue-300 hover:text-blue-700"}`}>{name}</button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[repeat(5,minmax(215px,1fr))] md:overflow-x-auto md:pb-2">
          {JOB_STAGES.map((stage) => {
            const items = grouped[stage.id as keyof typeof grouped] as Job[];
            const problems = stage.id === "REVIEW" ? grouped.problems : [];
            const tone = STAGE_TONE[stage.id];
            return (
              <section key={stage.id} aria-label={`${stage.label} 열`} className="min-h-[180px] rounded-3xl bg-[#e0e5ec] p-3 ring-1 ring-[#d5dae1]">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-2 text-base font-black"><span className={`h-2.5 w-2.5 rounded-full ${tone.dot}`} />{stage.label}</h3>
                  <span className="text-3xl font-black tracking-tight text-slate-900">{items.length + problems.length}</span>
                </div>
                <p className="mb-3 mt-1 text-xs text-slate-600">{stage.hint}</p>
                <div className="space-y-2">
                  {stage.id === "WAITING" ? <CenterOrderQueue compact jobs={jobs} onOpenJob={onOpenJob} onChanged={onJobsChanged ?? (async () => {})} onOpenQueue={onOpenCenterQueue} /> : null}
                  {problems.length ? (
                    <div role="alert" aria-label="보류·실패 작업" className="space-y-3 rounded-2xl bg-red-50 p-3 ring-1 ring-red-200">
                      <p className="text-sm font-black text-red-800">보류·실패 {problems.length}건 · 먼저 확인하세요</p>
                      {problems.map((job) => <KanbanCard key={job.id} job={job} now={now} onOpenJob={onOpenJob} onOpenRuns={onOpenRuns} />)}
                    </div>
                  ) : null}
                  {items.map((job) => <KanbanCard key={job.id} job={job} now={now} onOpenJob={onOpenJob} onOpenRuns={onOpenRuns} />)}
                  {!items.length && !problems.length ? <p className="rounded-2xl border border-dashed border-slate-300 p-4 text-center text-sm text-slate-600">해당 작업이 없습니다</p> : null}
                </div>
              </section>
            );
          })}
        </div>
      </section>
      <VendorBoardSection jobs={jobs} noOrders={noOrders ?? []} onSelect={onSelectVendor} onToggleNoOrder={onToggleNoOrder ?? (() => {})} />
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-3xl bg-white p-4 ring-1 ring-[#d5dae1]">
        <p className="text-sm text-slate-700">주문 완료 후, 검수한 명세서를 근거로 가상 입고와 출고를 한 쌍으로 등록합니다.</p>
        <Button variant="outline" onClick={onOpenInventory}>입출고 절차 보기<ArrowRight className="h-4 w-4" /></Button>
      </section>
    </div>
  );
}

function boardName(entry: BoardEntry) {
  const round = entry.round && entry.round !== entry.orderDeadline ? ` ${entry.round}` : "";
  return entry.displayName ?? `${entry.channel}${round}`;
}

function boardStatusClass(status: string) {
  if (status === "DONE") return "border-green-200 bg-green-50 text-green-800";
  if (status === "IN_PROGRESS") return "border-orange-200 bg-orange-50 text-orange-800";
  if (status === BOARD_STATUS.NO_ORDER) return "border-sky-200 bg-sky-50 text-sky-800";
  return "border-[#d5dae1] bg-slate-100 text-slate-700";
}

function methodIcon(kind: string | undefined) {
  if (kind === "EMAIL") return <Mail className="h-3.5 w-3.5" />;
  if (kind === "FAX") return <Printer className="h-3.5 w-3.5" />;
  if (kind === "KAKAO") return <MessageCircle className="h-3.5 w-3.5" />;
  if (kind === "ERP") return <Database className="h-3.5 w-3.5" />;
  return <Globe className="h-3.5 w-3.5" />;
}

// 시간표 순서로 오늘의 업체 회차를 나열한다. 카드를 누르면 발주 형태별 창이 열린다.
function VendorBoardSection({ jobs, noOrders, onSelect, onToggleNoOrder }: { jobs: Job[]; noOrders: VendorNoOrderRecord[]; onSelect: (key: string) => void; onToggleNoOrder: (item: BoardItem<Job>) => void }) {
  const now = new Date();
  const board = vendorBoard(jobs, now, noOrders);
  const summary = boardSummary(board);
  const today = kstParts(now);
  const times = [...new Set(board.map((item) => item.entry.orderDeadline ?? "마감 미정"))];
  return (
    <section aria-label="업체별 발주 현황" className="rounded-3xl bg-[#f7f8fa] p-3 sm:p-4 ring-1 ring-[#d5dae1]">
      <div className="flex flex-col gap-3 border-b border-slate-100 pb-3 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="text-xl font-black tracking-tight">오늘 업체별 발주</h2>
          <p className="mt-1 text-sm text-slate-600">{today?.date} · 직배 시간표 순서 · 업체를 누르면 발주서를 올리고 발주 형태별 작업을 진행합니다.{today && [0, 6].includes(today.weekday) ? " 주말에는 시간표 발주가 없습니다." : ""}</p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs font-bold">
          <span className="rounded-full border border-green-200 bg-green-50 px-3 py-1.5 text-green-800">발주 완료 <b className="text-base font-black">{summary.done}/{summary.total}</b></span>
          <span className="rounded-full border border-orange-200 bg-orange-50 px-3 py-1.5 text-orange-800">진행 중 <b className="text-base font-black">{summary.inProgress}</b></span>
          <span className="rounded-full border border-[#d5dae1] bg-slate-100 px-3 py-1.5 text-slate-700">발주 전 <b className="text-base font-black">{summary.before}</b></span>
          {summary.noOrder ? <span className="rounded-full border border-sky-200 bg-sky-50 px-3 py-1.5 text-sky-800">발주없음 <b className="text-base font-black">{summary.noOrder}</b></span> : null}
          {summary.overdue ? <span className="rounded-full border border-red-200 bg-red-50 px-3 py-1.5 text-red-800">마감 지남 <b className="text-base font-black">{summary.overdue}</b></span> : null}
        </div>
      </div>
      <div className="mt-3 space-y-3">
        {times.map((time) => (
          <div key={time} className="grid gap-2 border-t-2 border-slate-400 pt-3 first:border-t-0 first:pt-0 sm:grid-cols-[56px_minmax(0,1fr)]">
            <p className="pt-1 text-sm font-bold tabular-nums text-slate-800">{time}</p>
            <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5">
              {board.filter((item) => (item.entry.orderDeadline ?? "마감 미정") === time).map((item) => (
                <div key={item.key} className={`relative rounded-2xl border shadow-sm transition hover:-translate-y-0.5 hover:shadow-md ${item.status === "DONE" ? "border-green-200 bg-green-50/70" : item.status === "IN_PROGRESS" ? "border-orange-200 bg-orange-50/60" : item.status === BOARD_STATUS.NO_ORDER ? "border-sky-200 bg-sky-50/70" : item.overdue ? "border-red-200 bg-red-50/40" : "border-[#d5dae1] bg-white"}`}>
                <div className="p-2">
                  <button type="button" aria-label={`${boardName(item.entry)} ${item.statusLabel}`} onClick={() => onSelect(item.key)} className="flex w-full items-start justify-between gap-2 text-left">
                    <span className="min-w-0"><span className="block break-keep text-sm font-bold">{boardName(item.entry)}</span>{item.entry.vendor !== item.entry.channel ? <span className="block text-[11px] text-slate-600">{item.entry.vendor}</span> : null}</span>
                    <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${boardStatusClass(item.status)}`}>{item.statusLabel}</span>
                  </button>
                  <div className="mt-1 flex items-center gap-2">
                    <button type="button" tabIndex={-1} aria-hidden="true" onClick={() => onSelect(item.key)} className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-left text-sm text-slate-600">{methodIcon(item.action?.kind)}{item.action?.label ?? item.entry.method} · <span className="text-[15px] font-bold tabular-nums text-slate-800">접수 {item.entry.receiptDeadline ?? "미정"}</span></button>
                    {!item.jobs.length ? <span className="flex shrink-0 items-center gap-1.5"><span className="text-[11px] font-medium text-slate-600">발주 없음</span><button type="button" role="checkbox" aria-checked={item.status === BOARD_STATUS.NO_ORDER} disabled={!item.action} aria-label={`${boardName(item.entry)} 발주없음 표시`} onClick={() => onToggleNoOrder(item)} className={`flex h-5 w-5 items-center justify-center rounded border text-xs font-bold transition ${item.status === BOARD_STATUS.NO_ORDER ? "border-sky-600 bg-sky-600 text-white" : "border-slate-300 bg-white text-transparent hover:border-sky-500 hover:bg-sky-50"}`}>✓</button></span> : null}
                  </div>
                  {item.jobs.length || item.overdue ? <button type="button" tabIndex={-1} aria-hidden="true" onClick={() => onSelect(item.key)} className="block w-full text-left">
                    {item.jobs.length ? <span className="mt-1 block text-[11px] text-slate-600">오늘 발주서 {item.jobs.length}개{item.waitingReview ? " · 금액 확인·검토 중" : ""}</span> : null}
                    {item.overdue ? <span className="mt-1 block text-[11px] font-semibold text-red-700">발주마감 지남</span> : null}
                  </button> : null}
                </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

async function downloadOrderSheet(entry: BoardEntry, rows: OrderRow[]) {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("발주서");
  worksheet.addRows([ORDER_SHEET_HEADERS, ...orderSheetRows(rows)]);
  worksheet.columns.forEach((column) => { column.width = 22; });
  const buffer = await workbook.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buffer as BlobPart], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${(kstParts(new Date())?.date ?? "").replaceAll("-", "")}_직배(${entry.vendor}) 발주서.xlsx`;
  link.click();
  URL.revokeObjectURL(url);
}

function openPrintableOrder(entry: BoardEntry, rows: OrderRow[]) {
  const url = URL.createObjectURL(new Blob([printableOrderHtml(entry, rows)], { type: "text/html;charset=utf-8" }));
  window.open(url, "_blank", "noopener");
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const BUSY_JOB_STATUSES = ["QUEUED", "RUNNING", "AWAITING_REVIEW", "REVIEWED", "SUBMIT_QUEUED"];

// 저장 직후 금액 확인(PREPARE)을 자동으로 등록하는 업체. 다른 업체는 사람이 버튼으로 시작한다.
const AUTO_PREPARE_CHANNELS = autoPreparationChannels(process.env.NEXT_PUBLIC_ENABLE_EROUM_HTTP_PREPARE);

// 금액 확인 버튼과 자동 시작이 함께 쓰는 공통 검사. 부품 주문·수동 업체·시트 문제를 막는다.
function preparationProblem(job: Job): string | null {
  if (isRecipientPurged(job)) return RECIPIENT_PURGED_BLOCK;
  const ecountBlock = ecountSubmissionBlock(job);
  if (ecountBlock) return ecountBlock;
  if (isPartsOrder(job)) return `${PARTS_ORDER_LABEL}: 자동 준비·제출 대상이 아닙니다.`;
  const action = vendorAction(entryForJob(job) ?? normalizeChannelName(job.sourceSystem));
  if (action && !action.serverPrepare) return `${action.label} 업체는 자동 금액 확인 대상이 아닙니다. 발주 형태별 작업에서 진행해 주세요.`;
  return workbookProblem(job);
}

// 자동 시작은 허용 업체의 동일 업체 행이고 보류·실패 행이 하나도 없는 새 작업에만 허용한다.
function autoPrepareProblem(job: Job): string | null {
  if (!AUTO_PREPARE_CHANNELS.includes(normalizeChannelName(job.sourceSystem))) return "금액 확인 자동 시작 대상 업체가 아닙니다.";
  const problem = preparationProblem(job);
  if (problem) return `${problem} 금액 확인을 자동으로 시작하지 않았습니다.`;
  const rows = job.rows ?? [];
  const hold = rows.filter((row) => row.status === "HOLD").length;
  const failed = rows.filter((row) => row.status === "FAILED").length;
  if (hold || failed || job.holdRows || job.failedRows) return `보류 ${hold || job.holdRows || 0}건·실패 ${failed || job.failedRows || 0}건이 있어 금액 확인을 자동으로 시작하지 않았습니다. 행별 사유를 확인해 주세요.`;
  if (!rows.length || rows.some((row) => row.status !== "READY")) return "확인되지 않은 행이 있어 금액 확인을 자동으로 시작하지 않았습니다.";
  if (rows.some((row) => normalizeChannelName(row.sourceSystem) !== normalizeChannelName(job.sourceSystem))) return "다른 업체 행이 섞여 있어 금액 확인을 자동으로 시작하지 않았습니다.";
  if (job.status !== "READY") return "저장 상태가 준비 완료가 아니어서 금액 확인을 자동으로 시작하지 않았습니다.";
  return null;
}

// 금액 확인 등록 내용. 회사 PC 상주 워커가 QUEUED·PREPARE 작업을 가져가 장바구니·주문서·금액을 확인한다.
function preparationPatch(queuedAt: string, reservation: ReturnType<typeof nextPreparation> | null = null) {
  return {
    status: "QUEUED",
    scheduledPreparation: reservation,
    executionMode: "PREPARE",
    dashboardReview: {
      state: "QUEUED",
      required: true,
      finalSubmissionApproved: false,
      updatedAt: queuedAt,
    },
    updatedAt: queuedAt,
  };
}

// 작업 한 건에 대한 발주 형태별 동작. 이 화면은 메일·팩스·카톡을 보내지 않는다.
function VendorOrderActions({ job, loading, onNotice, onMarkDone, onUndoDone }: { job: Job; loading: boolean; onNotice: (text: string) => void; onMarkDone: (job: Job) => void; onUndoDone: (job: Job) => void }) {
  const entry = entryForJob(job);
  const action = entry ? vendorAction(entry) : null;
  if (!entry || !action || !action.manualDone) return null;
  const rows = job.rows ?? [];
  const draft = orderDraft(entry, rows);
  const done = jobOrderDone(job);
  const unresolved = (job.holdRows ?? 0) + (job.failedRows ?? 0);
  const copy = async (text: string, label: string) => onNotice(await copyText(text) ? `${label}을 복사했습니다.` : `${label} 복사에 실패했습니다. 칸에서 직접 복사해 주세요.`);
  const mailto = `mailto:?subject=${encodeURIComponent(draft.subject)}&body=${encodeURIComponent(draft.text)}`;
  const textOnly = action.warnings.some((warning) => warning.includes("텍스트"));
  return (
    <section aria-label={`${boardName(entry)} 발주 작업`} className="space-y-3 rounded-xl border border-[#d5dae1] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">{action.label}<span className="ml-2 text-xs font-normal text-slate-600">{job.totalRows}건{unresolved ? ` · 확인 필요 ${unresolved}행` : ""}</span></p>
        <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${boardStatusClass(done ? "DONE" : "IN_PROGRESS")}`}>{done ? BOARD_STATUS_LABEL.DONE : BOARD_STATUS_LABEL.IN_PROGRESS}</span>
      </div>
      {action.kind === "EMAIL" ? (
        <div className="space-y-2">
          <Input aria-label="메일 제목" readOnly value={draft.subject} />
          <textarea aria-label="메일 본문" readOnly value={draft.text} className="h-40 w-full rounded-lg border border-[#d5dae1] p-2 text-xs leading-5" />
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void copy(`${draft.subject}\n\n${draft.text}`, "메일 초안")}><Copy className="h-4 w-4" />메일 초안 복사</Button>
            <Button variant="outline" disabled={mailto.length > 1900} onClick={() => { window.location.href = mailto; }}><Mail className="h-4 w-4" />메일 앱에서 초안 열기</Button>
            <Button variant="outline" onClick={() => void downloadOrderSheet(entry, rows)}><Download className="h-4 w-4" />발주서 엑셀 내려받기</Button>
          </div>
          <p className="text-xs text-slate-600">받는 사람은 공개 저장소에 두지 않으므로 로컬 메모에서 확인해 넣습니다. 메일 앱은 초안만 열며 자동으로 보내지 않습니다.{mailto.length > 1900 ? " 본문이 길어 메일 앱 열기는 꺼져 있습니다. 복사해 붙여 넣으세요." : ""}</p>
        </div>
      ) : action.kind === "FAX" ? (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => openPrintableOrder(entry, rows)}><Printer className="h-4 w-4" />인쇄용 발주서 열기</Button>
            <Button variant="outline" onClick={() => void downloadOrderSheet(entry, rows)}><Download className="h-4 w-4" />발주서 엑셀 내려받기</Button>
          </div>
          <p className="text-xs text-slate-600">팩스 번호는 로컬 메모에서 확인합니다. 인쇄 화면만 열며 팩스를 보내지 않습니다.</p>
        </div>
      ) : action.kind === "KAKAO" ? (
        <div className="space-y-2">
          <textarea aria-label="카톡 문구" readOnly value={draft.text} className="h-40 w-full rounded-lg border border-[#d5dae1] p-2 text-xs leading-5" />
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void copy(draft.text, "카톡 문구")}><Copy className="h-4 w-4" />카톡 문구 복사</Button>
            {textOnly ? null : <Button variant="outline" onClick={() => void downloadOrderSheet(entry, rows)}><Download className="h-4 w-4" />발주서 엑셀 내려받기</Button>}
          </div>
          <p className="text-xs text-slate-600">문구를 복사해 업체 {action.label === "카톡친구 발주" ? "친구 채팅" : "카톡방"}에 붙여 넣습니다. 이 화면은 카톡을 보내지 않습니다.</p>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {action.url ? <Button variant="outline" onClick={() => window.open(action.url ?? "", "_blank", "noopener")}><ExternalLink className="h-4 w-4" />{action.kind === "ERP" ? "ERP 포털 열기" : "B2B몰 열기"}</Button> : null}
            <Button variant="outline" onClick={() => void copy([ORDER_SHEET_HEADERS, ...orderSheetRows(rows)].map((cells) => cells.join("\t")).join("\n"), "입력값")}><Copy className="h-4 w-4" />입력값 복사</Button>
            <Button variant="outline" onClick={() => void downloadOrderSheet(entry, rows)}><Download className="h-4 w-4" />발주서 엑셀 내려받기</Button>
          </div>
          <p className="text-xs text-slate-600">{action.kind === "ERP" ? "ERP 품목코드·거래처는 자동 확정하지 않습니다. 포털에서 품목·수량·납품처를 대조해 등록하세요." : "이 B2B몰은 아직 자동 주문이 연결되지 않았습니다. 사이트에서 상품·옵션·신규 배송지를 직접 입력하세요."}</p>
        </div>
      )}
      {isEcountJob(job) ? <p role="note" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">{ECOUNT_PENDING_NOTICE}</p> : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
        {done ? (
          <>
            <p className="text-xs text-emerald-700">{job.vendorOrderDone?.doneAt ? `${formatDateTime(job.vendorOrderDone.doneAt)} ${job.vendorOrderDone.doneByName} 완료 표시` : "발주 완료"}</p>
            {job.vendorOrderDone?.doneAt ? <Button variant="outline" size="sm" disabled={loading || isRecipientPurged(job)} title={isRecipientPurged(job) ? RECIPIENT_PURGED_BLOCK : undefined} onClick={() => onUndoDone(job)}><Undo2 className="h-4 w-4" />완료 표시 취소</Button> : null}
          </>
        ) : (
          <AlertDialog>
            <AlertDialogTrigger asChild><Button disabled={loading || BUSY_JOB_STATUSES.includes(job.status)}><CheckCircle2 className="h-4 w-4" />발주 완료 표시</Button></AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{boardName(entry)} 발주 완료로 표시할까요?</AlertDialogTitle>
                <AlertDialogDescription>업체에 실제로 보낸 뒤에만 누르세요. 이 화면은 메일·팩스·카톡을 보내지 않고 완료 기록만 남깁니다.{unresolved ? ` 확인 필요 행 ${unresolved}개가 포함되어 있습니다.` : ""}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>취소</AlertDialogCancel>
                <AlertDialogAction onClick={() => onMarkDone(job)}>발주 완료 표시</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>
    </section>
  );
}

function VendorOrderDialog({ item, loading, notice, onClose, onUpload, onOpenJob, onNotice, onMarkDone, onUndoDone, onNoOrder, onUndoNoOrder }: {
  item: BoardItem<Job> | null;
  loading: boolean;
  notice: string;
  onClose: () => void;
  onUpload: (entry: BoardEntry) => void;
  onOpenJob: (id: string) => void;
  onNotice: (text: string) => void;
  onMarkDone: (job: Job) => void;
  onUndoDone: (job: Job) => void;
  onNoOrder: (item: BoardItem<Job>) => void;
  onUndoNoOrder: (item: BoardItem<Job>) => void;
}) {
  const entry = item?.entry;
  const action = item?.action;
  return (
    <Dialog open={Boolean(item)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-2xl">
        {item && entry ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex flex-wrap items-center gap-2">{boardName(entry)}<span className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${boardStatusClass(item.status)}`}>{item.statusLabel}</span></DialogTitle>
              <DialogDescription>{action?.label ?? entry.method} · 발주마감 {entry.orderDeadline ?? "미정"} · 접수마감 {entry.receiptDeadline ?? "미정"}{entry.vendor !== entry.channel ? ` · 시간표 표기 ${entry.vendor}` : ""}{entry.note ? ` · ${entry.note}` : ""}</DialogDescription>
            </DialogHeader>
            {action?.warnings.length ? <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">{action.warnings.map((warning) => <p key={warning}>{warning}</p>)}</div> : null}
            {item.overdue ? <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">발주마감({entry.orderDeadline})이 지났습니다. 업체 접수 가능 여부를 먼저 확인하세요.</p> : null}
            <ol className="grid gap-2 sm:grid-cols-2">
              {(action?.steps ?? []).map((step, index) => <li key={step} className="flex gap-2 rounded-lg bg-slate-50 p-2 text-xs text-slate-600"><span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-[11px] font-semibold text-emerald-800">{index + 1}</span>{step}</li>)}
            </ol>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => onUpload(entry)} disabled={loading || !action}><Upload className="h-4 w-4" />{entry.channel} 발주서 업로드</Button>
              {(action?.kind === "B2B_MANUAL" || action?.kind === "ERP") && action.url ? <Button variant="outline" onClick={() => window.open(action.url ?? "", "_blank", "noopener")}><ExternalLink className="h-4 w-4" />{action.kind === "ERP" ? "ERP 포털 열기" : "B2B몰 열기"}</Button> : null}
            </div>
            {item.status === BOARD_STATUS.NO_ORDER ? (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-sky-200 bg-sky-50 p-3">
                <p className="text-sm text-sky-800">오늘은 발주없음으로 표시했습니다.</p>
                <Button variant="outline" size="sm" disabled={loading} onClick={() => onUndoNoOrder(item)}><Undo2 className="h-4 w-4" />발주없음 표시 취소</Button>
              </div>
            ) : item.status === BOARD_STATUS.BEFORE ? (
              <Button variant="outline" disabled={loading || !action} onClick={() => onNoOrder(item)}>발주없음 표시</Button>
            ) : null}
            <p className="text-xs text-slate-600">{!action ? "발주 방식 확인 전에는 업로드·예약·발주 완료 표시를 사용할 수 없습니다." : action.kind === "B2B_AUTO" ? "보필·이로움은 금액 확인 후 검토 수락하고 주문하기에서 승인 코드를 입력합니다. 이로움은 배송지마다 상품 1~30행(배송지 여러 곳 가능, 같은 배송지에 같은 상품·옵션 2행은 보류), 월 마감 정산, 설치비·도서산간비 0원만 허용하며, 배송지별로 차례로 주문하다 앞 주문 결과가 확인되지 않으면 나머지는 보내지 않습니다." : "업로드하면 주문 관리 화면에서 시트 확인·저장한 뒤, 이 창이나 주문 상세에서 발주 형태에 맞는 초안을 만들고 보낸 뒤 완료 표시합니다."}</p>
            {notice ? <p className="rounded-lg bg-[#fff8e6] px-3 py-2 text-sm text-slate-800">{notice}</p> : null}
            <div className="space-y-3">
              <h3 className="text-sm font-semibold">오늘 올린 발주서 {item.jobs.length}개</h3>
              {item.jobs.length ? item.jobs.map((job) => (
                <div key={job.id} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-sm"><span className="min-w-0 truncate font-medium">{job.filename}</span><Badge className={statusClass(job.status)}>{statusLabel(job.status)}</Badge></div>
                  {action?.manualDone ? <VendorOrderActions job={job} loading={loading} onNotice={onNotice} onMarkDone={onMarkDone} onUndoDone={onUndoDone} /> : null}
                  <Button variant="ghost" size="sm" onClick={() => onOpenJob(job.id)}>주문 관리에서 열기<ArrowRight className="h-4 w-4" /></Button>
                </div>
              )) : <p className="rounded-lg border border-dashed border-slate-300 p-4 text-sm text-slate-600">아직 올린 발주서가 없습니다.</p>}
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function OrderChannelSidebar({ onSelect, selected, groupOrder }: { groupOrder: string[]; onSelect: (channel: string | null) => void; selected: string | null }) {
  return (
    <aside className="mt-5 border-t border-[#d5dae1] px-2 pt-5">
      <div className="border-b border-[#d5dae1] px-2 pb-3">
        <p className="text-xs font-semibold uppercase tracking-[0.16em] text-blue-700">주문 채널</p>
        <button onClick={() => onSelect(null)} className={`mt-3 w-full rounded-lg px-3 py-3 text-left text-sm font-medium ${!selected ? "bg-blue-50 font-bold text-blue-700" : "text-slate-600"}`}>전체 채널</button>
      </div>
      <div className="mt-3 space-y-4">
        {mergeMenuOrder(groupOrder, orderChannelGroups.map(group => group.title)).map(title => orderChannelGroups.find(group => group.title === title)!).map((group) => (
          <section key={group.title}>
            <div className="px-2">
              <h3 className="text-sm font-bold text-slate-900">{group.title}</h3>
            </div>
            <div className="mt-1.5 space-y-1">
              {group.items.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`flex w-full items-center rounded-lg px-3 py-3 text-left text-sm font-medium transition hover:bg-blue-50 ${selected === item ? "bg-blue-50 font-bold text-blue-700" : "text-slate-600"}`}
                  onClick={() => onSelect(item)}
                >
                  <span className="mr-2 h-1.5 w-1.5 rounded-full bg-slate-300" />
                  <span className="min-w-0"><span className="block truncate">{item}</span><span className="mt-1 block break-keep text-sm font-medium leading-5 tabular-nums text-slate-600">{scheduleLabel(item)}</span></span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </aside>
  );
}

function OverviewCard({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-[#d5dae1] bg-slate-50 p-4">
      <span className="text-sm text-slate-600">{label}</span>
      <strong className="mt-2 block text-2xl">{value.toLocaleString()}</strong>
    </div>
  );
}

export default function OrderOpsApp() {
  const [scheduleSettings, setScheduleSettings] = useState<ScheduleSettings>(() => readSchedule(null));
  const [scheduleError, setScheduleError] = useState('시간표를 불러오는 중입니다.');
  const [menuOrder, setMenuOrder] = useState<MenuOrder>({ sections: [], groups: [] });
  const latestScheduleVersion = useRef(0);
  function scheduleSaved(settings: ScheduleSettings) {
    if (settings.version < latestScheduleVersion.current) return;
    latestScheduleVersion.current = settings.version;
    applySchedule(settings.version === 0 ? null : settings); setScheduleSettings(settings); setScheduleError('');
  }
  async function refreshSchedule() {
    try { scheduleSaved(await loadScheduleSettings()); }
    catch (error) { setScheduleFailure(); setScheduleError(error instanceof Error ? error.message : '시간표를 읽지 못했습니다.'); }
  }
  useEffect(() => {
    const initial = window.setTimeout(() => void refreshSchedule(), 0);
    void loadMenuOrder().then(order => setMenuOrder({ sections: order?.sections || [], groups: order?.groups || [] })).catch(() => setMessage('메뉴 순서를 읽지 못했습니다. 기본 순서로 표시합니다.'));
    const timer = window.setInterval(() => void refreshSchedule(), 15_000);
    return () => { window.clearTimeout(initial); window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const inputRef = useRef<HTMLInputElement>(null);
  const orderListRef = useRef<HTMLElement>(null);
  const orderDetailRef = useRef<HTMLElement>(null);
  const vendorInputRef = useRef<HTMLInputElement>(null);
  const pendingVendorTarget = useRef<UploadTarget | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [activeJob, setActiveJob] = useState<Job | null>(null);
  const [showOrderDetail, setShowOrderDetail] = useState(false);
  const [previewRows, setPreviewRows] = useState<OrderRow[]>([]);
  const [uploadWorkbook, setUploadWorkbook] = useState<Workbook | null>(null);
  const [sourceWorkbook, setSourceWorkbook] = useState<SourceWorkbook | null>(null);
  const [selectedSheet, setSelectedSheet] = useState("");
  const uploadGeneration = useRef(0);
  const hasUpload = useRef(false);
  const [filename, setFilename] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(() => new Date());
  const [selectedDateKey, setSelectedDateKey] = useState(() => toDateKey(new Date()));
  const [viewMode, setViewMode] = useState<PageMode>("overview");
  const [selectedChannel, setSelectedChannel] = useState<string | null>(null);
  const [jobSearch, setJobSearch] = useState("");
  const [jobFilter, setJobFilter] = useState("all");
  const [uploadTarget, setUploadTarget] = useState<UploadTarget | null>(null);
  const [vendorDialogKey, setVendorDialogKey] = useState<string | null>(null);
  const [vendorNotice, setVendorNotice] = useState("");
  const [vendorNoOrders, setVendorNoOrders] = useState<VendorNoOrderRecord[]>([]);
  const [workerStatus, setWorkerStatus] = useState<{ lastSeenAt?: string; state?: string } | null>(null);
  const [retentionStatus, setRetentionStatus] = useState<RetentionStatus | null>(null);
  // 90일 보존 판정용. 목록을 새로 불러올 때마다 기준 시각과 센터 대기열을 갱신한다.
  const [retentionCheck, setRetentionCheck] = useState<{ now: number; centerQueue: Record<string, unknown> | null }>(() => ({ now: Date.now(), centerQueue: null }));
  const [loginStop, setLoginStop] = useState<LoginStop | null>(null);
  const [resumingLogin, setResumingLogin] = useState(false);
  const [selectedJobIds, setSelectedJobIds] = useState<Set<string>>(() => new Set());
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  useEffect(() => {
    if (viewMode === "orders") (showOrderDetail ? orderDetailRef : orderListRef).current?.focus({ preventScroll: true });
  }, [viewMode, showOrderDetail]);
  const partsJobs = jobs.filter(job => job.orderKind === PARTS_ORDER_KIND);
  const visibleJobs = jobs.filter((job) => {
    if (job.orderKind === PARTS_ORDER_KIND) return false;
    const matchesChannel = !selectedChannel || normalizeChannelName(job.sourceSystem) === selectedChannel;
    const matchesSearch = `${job.filename} ${job.sourceSystem} ${(job.rows ?? []).map((row) => `${row.orderId ?? ""} ${row.productName ?? ""} ${row.recipientName ?? ""}`).join(" ")}`.toLowerCase().includes(jobSearch.toLowerCase());
    const matchesStatus = jobFilter === "all" || (jobFilter === "completed" ? job.status === "COMPLETED" : ["READY", "AWAITING_REVIEW", "REVIEWED", "QUEUED", "SUBMIT_QUEUED", "RUNNING"].includes(job.status));
    return matchesChannel && matchesSearch && matchesStatus;
  });

  const selectAll = selectAllState(visibleJobs, selectedJobIds);
  const selectedJobs = deletableSelection(jobs, selectedJobIds);

  function toggleJobSelection(id: string) {
    setSelectedJobIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const rows = activeJob ? recipientDisplayRows<OrderRow>(activeJob) : previewRows;
  const orderSummary = useMemo(
    () => ({
      total: rows.length,
      ready: rows.filter((row) => row.status === "READY").length,
      hold: rows.filter((row) => row.status === "HOLD").length,
      failed: rows.filter((row) => row.status === "FAILED").length,
    }),
    [rows],
  );
  const globalSummary = useMemo(
    () => ({
      total: jobs.reduce((sum, job) => sum + job.totalRows, 0),
      ready: jobs.reduce((sum, job) => sum + job.readyRows, 0),
      hold: jobs.reduce((sum, job) => sum + job.holdRows, 0),
      failed: jobs.reduce((sum, job) => sum + job.failedRows, 0),
    }),
    [jobs],
  );
  const summary = viewMode === "orders" && showOrderDetail ? orderSummary : globalSummary;
  // 이카운트 업체(화면에 연 업체만) 발주서는 만들어질 주문서를 계획해 보여 준다. 수령인 정보를 지운 작업은 보이지 않는다.
  const ecountVendor = activeJob
    ? (isRecipientPurged(activeJob) ? null : ecountVendorOf(activeJob.sourceSystem))
    : ecountVendorOf(uploadTarget?.channel || previewRows[0]?.sourceSystem);
  const ecountView = useMemo(
    () => (ecountVendor && isOpenEcountVendor(ecountVendor) && rows.length ? buildEcountOrderView(ecountVendor, rows, ecountProductMap, activeJob?.ecountSplitRows) : null),
    [ecountVendor, rows, activeJob?.ecountSplitRows],
  );

  async function openJob(id: string) {
    const generation = ++uploadGeneration.current;
    let data: Job | null;
    try {
      data = await getOrderJob(id) as Job | null;
    } catch (error) {
      if (generation === uploadGeneration.current) setMessage(error instanceof Error ? error.message : "작업을 불러오지 못했습니다.");
      return;
    }
    if (generation !== uploadGeneration.current) return;
    if (!data) {
      setMessage("작업을 불러오지 못했습니다.");
      return;
    }
    setActiveJob(data);
    setShowOrderDetail(true);
    hasUpload.current = false;
    setUploadTarget(null);
    setUploadWorkbook(null);
    setSourceWorkbook(null);
    setSelectedSheet("");
    setPreviewRows([]);
    setFilename(data.filename);
  }

  async function loadJobs(silent = false) {
    const generation = uploadGeneration.current;
    if (!silent) setLoading(true);
    try {
      // 회사 PC 응답 기록은 보조 정보다. 읽기 실패가 작업 목록 갱신을 막지 않게 한다.
      const [data, noOrders, heartbeat, retention] = await Promise.all([listOrderJobs(), listVendorNoOrders(),
        Promise.resolve().then(() => getWorkerStatus()).catch(() => null),
        Promise.resolve().then(() => getRetentionStatus()).catch(() => null)]);
      const centerQueue = await Promise.resolve().then(() => listCenterQueue()).catch(() => null);
      const refreshedJobs = data as Job[];
      setJobs(refreshedJobs);
      setVendorNoOrders(noOrders);
      setWorkerStatus(heartbeat ?? null);
      setRetentionStatus(retention ?? null);
      setRetentionCheck({ now: Date.now(), centerQueue: (centerQueue as Record<string, unknown> | null) ?? null });
      try { setLoginStop(await getLoginStop()); } catch { /* 마지막으로 확인한 정지 알림을 유지한다. */ }
      if (generation !== uploadGeneration.current || hasUpload.current) return;
      if (activeJob) {
        const refreshedActiveJob = refreshedJobs.find((job) => job.id === activeJob.id);
        if (refreshedActiveJob) setActiveJob(refreshedActiveJob);
      }
    } catch (error) {
      if (!silent) setMessage(error instanceof Error ? error.message : "작업 목록 오류");
    } finally {
      if (!silent) setLoading(false);
    }
  }

  async function handleFile(file: File, target: UploadTarget | null = null) {
    const generation = ++uploadGeneration.current;
    hasUpload.current = true;
    setViewMode("orders");
    setShowOrderDetail(true);
    setMessage("");
    setUploadTarget(target);
    setFilename(file.name);
    setActiveJob(null);
    setPreviewRows([]);
    setUploadWorkbook(null);
    setSourceWorkbook(null);
    setSelectedSheet("");
    if (!file.name.toLowerCase().endsWith(".xlsx")) {
      setMessage("주문 파일은 .xlsx 형식으로 올려주세요.");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setMessage("엑셀 파일은 10MB 이하로 올려주세요.");
      return;
    }
    const targetProblem = uploadTargetProblem(target, file.name);
    if (targetProblem) {
      setMessage(targetProblem);
      return;
    }
    try {
      const workbook = await loadXlsx(file);
      if (generation !== uploadGeneration.current) return;
      const source = inspectWorkbook(workbook, file.name);
      setUploadWorkbook(workbook);
      setSourceWorkbook(source);
      const visible = source.sheets.filter(sheet => sheet.state === "visible");
      if (!visible.length) throw new Error("보이는 시트가 없습니다. 발주 대상을 확인해 주세요.");
      if (visible.length > 1) {
        setMessage("시트가 여러 개여서 보류했습니다. 아래 목록을 확인하고 처리할 시트 하나를 선택해 주세요.");
      } else {
        selectUploadSheet(workbook, file.name, visible[0].name, target);
      }
    } catch (error) {
      if (generation !== uploadGeneration.current) return;
      setMessage(error instanceof Error ? error.message : "엑셀 파일을 읽지 못했습니다.");
    }
  }

  function selectUploadSheet(workbook: Workbook, name: string, sheet: string, target: UploadTarget | null) {
    setSelectedSheet(sheet);
    setPreviewRows([]);
    if (!sheet) { setMessage("처리할 시트를 선택해 주세요."); return; }
    try {
      const parsed = parseXlsx(workbook, name, sheet, target).map(validateOrder);
      setPreviewRows(parsed);
      setMessage(`${target ? `${target.channel} 발주서로 ` : ""}${sheet} 시트에서 ${parsed.length}건을 읽었습니다. 선택한 시트만 저장합니다.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "선택한 시트를 읽지 못했습니다.");
    }
  }

  async function saveJob() {
    if (!previewRows.length || !filename || workbookProblem({ filename, selectedSheet, sourceWorkbook, rows: previewRows })) return;
    setLoading(true);
    try {
      const now = new Date().toISOString();
      const { normalRows, partsRows } = partitionOrderRows(previewRows);
      let job: { id: string } | undefined;
      const created: Job[] = [];
      for (const sourceBatch of [normalRows, partsRows].filter(batch => batch.length)) {
        const parts = sourceBatch === partsRows;
        // 이카운트 업체 발주서는 주문서 계획을 먼저 만들어 보류 행·전체 상태를 작업에 함께 저장한다. 이 작업은 제출 대상이 아니다.
        const ecountVendor = parts ? null : ecountVendorOf(uploadTarget?.channel || sourceBatch[0]?.sourceSystem);
        const ecountSplitRows = ecountVendor ? partsRows.map((row) => row.lineNo) : [];
        const ecountView = ecountVendor ? buildEcountOrderView(ecountVendor, sourceBatch, ecountProductMap, ecountSplitRows) : null;
        const batch = ecountView ? applyEcountRowHolds(sourceBatch, ecountView) : sourceBatch;
        const readyRows = batch.filter((row) => row.status === "READY").length;
        const holdRows = batch.filter((row) => row.status === "HOLD").length;
        const failedRows = batch.filter((row) => row.status === "FAILED").length;
        const planHold = ecountView?.status === "HOLD";
        job = await createOrderJob({
          filename,
          orderKind: parts ? PARTS_ORDER_KIND : "STANDARD",
          scheduleKey: parts ? null : uploadTarget?.key ?? null,
          selectedSheet,
          sourceWorkbook,
          ...(ecountSplitRows.length ? { ecountSplitRows } : {}),
          sourceSystem: parts ? PARTS_ORDER_LABEL : uploadTarget?.channel || batch[0]?.sourceSystem || "미지정",
          status: failedRows ? "FAILED" : holdRows || planHold ? "HOLD" : "READY",
          totalRows: batch.length,
          readyRows,
          holdRows,
          failedRows,
          createdByName: "주문 운영자",
          createdByEmail: "",
          updatedByName: "주문 운영자",
          updatedByEmail: "",
          createdAt: now,
          updatedAt: now,
          rows: batch,
          auditLogs: [{ id: `${Date.now()}-created`, jobId: "", action: "ORDER_CREATED", actorName: "주문 운영자", actorEmail: "", detail: `${filename} 주문 ${batch.length}건 접수`, createdAt: now }],
        });
        if (job) created.push(job as unknown as Job);
      }
      let savedMessage = uploadTarget && vendorAction(uploadTarget.channel)?.manualDone ? `클라우드 작업으로 저장했습니다. 아래 ${vendorAction(uploadTarget.channel)?.label} 작업에서 초안을 만들고, 업체에 보낸 뒤 발주 완료로 표시하세요.` : "클라우드 작업으로 저장했습니다.";
      if (created.some(item => isEcountJob(item))) savedMessage = `클라우드 작업으로 저장했습니다. ${ECOUNT_PENDING_NOTICE}`;
      // 허용 업체 작업은 저장 직후 금액 확인을 등록한다. 센터 행을 합친 저장 결과로 검사한다.
      const autoJob = created.find(item => item.orderKind !== PARTS_ORDER_KIND && AUTO_PREPARE_CHANNELS.includes(normalizeChannelName(item.sourceSystem)));
      if (autoJob) {
        const problem = autoPrepareProblem(autoJob);
        if (problem) savedMessage = `클라우드 작업으로 저장했습니다. ${problem}`;
        else {
          try {
            await updateOrderJob(autoJob.id, preparationPatch(new Date().toISOString()));
            savedMessage = "클라우드 작업으로 저장하고 금액 확인을 자동으로 시작했습니다. 회사 PC가 확인을 마치면 금액 확인 결과 탭에서 검토해 주세요.";
          } catch (error) {
            savedMessage = `클라우드 작업으로 저장했지만 금액 확인 자동 시작에 실패했습니다(${error instanceof Error ? error.message : "상태 변경 오류"}). 금액 확인 실행 버튼을 눌러 주세요.`;
          }
        }
      }
      setMessage(savedMessage);
      setPreviewRows([]);
      await loadJobs();
      if (job) await openJob(String(job.id));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "저장 오류");
    } finally {
      setLoading(false);
    }
  }

  async function queueExecution(reserve = false) {
    if (!activeJob) return;
    const problem = preparationProblem(activeJob);
    if (problem) { setMessage(problem); return; }
    setLoading(true);
    try {
      const queuedAt = new Date().toISOString();
      if (reserve && process.env.NEXT_PUBLIC_ENABLE_ORDER_PREPARATION_SCHEDULING !== "true") throw new Error("현재 학습·준비 모드입니다. 예약 실행은 꺼져 있습니다.");
      if (reserve && scheduleError) throw new Error('시간표를 먼저 불러온 뒤 예약해 주세요.');
      const reservation = reserve ? nextPreparation(activeJob.sourceSystem) : null;
      if (reserve && !reservation) throw new Error("마감 시각이 없어 예약할 수 없습니다.");
      if (reserve && rows.some((row) => normalizeChannelName(row.sourceSystem) !== normalizeChannelName(activeJob.sourceSystem))) throw new Error("업체별로 주문을 나누어 예약해 주세요.");
      await updateOrderJob(activeJob.id, preparationPatch(queuedAt, reservation));
      setMessage(reservation ? `${formatDateTime(reservation.runAt)} 준비 예약을 등록했습니다. 실제 제출에는 검토와 최종 승인이 필요합니다.` : "금액 확인을 등록했습니다. 회사 PC가 확인을 마치면 금액 확인 결과 탭에서 검토합니다.");
      await loadJobs();
      await openJob(activeJob.id);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "상태 변경 오류");
    } finally {
      setLoading(false);
    }
  }

  async function reviewWorkerResult(decision: "ACCEPTED" | "ON_HOLD", note = "") {
    if (isEcountJob(activeJob)) { setMessage(ecountSubmissionBlock(activeJob) ?? ""); return; }
    if (!activeJob?.report || activeJob.status !== "AWAITING_REVIEW") return;
    setLoading(true);
    const reviewedAt = new Date().toISOString();
    const actor = currentActor();
    try {
      await updateOrderJob(activeJob.id, {
        status: decision === "ACCEPTED" ? "REVIEWED" : "HOLD",
        dashboardReview: {
          state: decision,
          required: false,
          finalSubmissionApproved: false,
          updatedAt: reviewedAt,
          // 로그인한 Google 계정을 남긴다. 계정을 알 수 없으면 기존 표기를 쓴다.
          reviewedByName: actor?.name || "주문 운영자",
          reviewedByEmail: actor?.email || "",
          decision,
          note,
        },
        updatedAt: reviewedAt,
      });
      setMessage(decision === "ACCEPTED" ? "검토 결과를 이 페이지에 수락 기록했습니다. 최종 주문 제출은 별도 승인 단계입니다." : "검토 결과를 보류로 기록했습니다.");
      await loadJobs();
      await openJob(activeJob.id);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "검토 결과 저장 오류");
    } finally {
      setLoading(false);
    }
  }

  async function removeCenter(centerId: string) {
    if (!activeJob) return;
    setLoading(true);
    try {
      await excludeCenterRow(activeJob.id, centerId);
      setMessage('센터 상품을 대기열로 돌렸습니다. 남은 행은 금액 확인과 검토·승인을 다시 진행해 주세요.');
      await loadJobs(); await openJob(activeJob.id);
    } catch (error) { setMessage(error instanceof Error ? error.message : '센터 제외 실패'); }
    finally { setLoading(false); }
  }

  async function deleteActiveJob() {
    if (!activeJob) return;
    setLoading(true);
    try {
      await deleteOrderJob(activeJob.id);
      ++uploadGeneration.current;
      hasUpload.current = false;
      setActiveJob(null); setFilename(''); setPreviewRows([]); setShowOrderDetail(false);
      setMessage('작업을 삭제하고 센터 예약 상품을 대기열로 돌렸습니다.');
      await loadJobs(true);
    } catch (error) { setMessage(error instanceof Error ? error.message : '작업 삭제 실패'); }
    finally { setLoading(false); }
  }

  async function deleteSelectedJobs() {
    const ids = selectedJobs.map((job) => job.id);
    if (!ids.length) return;
    setLoading(true);
    try {
      await deleteOrderJobs(ids);
      if (activeJob && ids.includes(activeJob.id)) {
        ++uploadGeneration.current;
        hasUpload.current = false;
        setActiveJob(null); setFilename(""); setPreviewRows([]); setShowOrderDetail(false);
      }
      setSelectedJobIds(new Set());
      setMessage(`주문 작업 ${ids.length}개를 삭제했습니다. 센터 예약 상품은 대기열로 돌렸습니다.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "작업 삭제 실패");
    } finally {
      await loadJobs(true);
      setLoading(false);
    }
  }

  async function queueFinalSubmission(approvalCode: string) {
    if (isEcountJob(activeJob)) { setMessage(ecountSubmissionBlock(activeJob) ?? ""); return; }
    if (isPartsOrder(activeJob)) { setMessage(`${PARTS_ORDER_LABEL}: 자동 준비·제출 대상이 아닙니다.`); return; }
    if (workbookProblem(activeJob)) return;
    if (!activeJob?.report || loading) return;
    const problem = submissionProblem(activeJob);
    if (problem) { setMessage(problem); return; }
    if (!approvalCode.trim()) { setMessage("승인 코드를 입력해 주세요."); return; }
    setLoading(true);
    const approvedAt = new Date().toISOString();
    const requestId = window.crypto.randomUUID();
    const auditId = `${Date.now()}-submit-approved`;
    const actor = currentActor();
    try {
      const proofBytes = new TextEncoder().encode(`${activeJob.id}:${requestId}:${approvalCode}`);
      const proofBuffer = await window.crypto.subtle.digest("SHA-256", proofBytes);
      const approvalProof = Array.from(new Uint8Array(proofBuffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const contentBytes = new TextEncoder().encode(`${activeJob.id}:${requestId}:${submissionContent(activeJob)}:${approvalCode}`);
      const contentBuffer = await window.crypto.subtle.digest("SHA-256", contentBytes);
      const contentApprovalProof = Array.from(new Uint8Array(contentBuffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
      // 한 번의 사용자 승인으로 기존 REVIEWED → SUBMIT_QUEUED 순서를 유지한다.
      // 검토 저장에 실패하면 최종 제출 요청은 기록하지 않는다.
      const acceptedReview = {
        ...activeJob.dashboardReview,
        state: "ACCEPTED",
        required: false,
        decision: "ACCEPTED",
        reviewedByName: actor?.name || "주문 운영자",
        reviewedByEmail: actor?.email || "",
        finalSubmissionApproved: false,
        updatedAt: approvedAt,
      };
      if (activeJob.status === "AWAITING_REVIEW") {
        await updateOrderJob(activeJob.id, { status: "REVIEWED", dashboardReview: acceptedReview, updatedAt: approvedAt });
      }
      await updateOrderJob(activeJob.id, {
        status: "SUBMIT_QUEUED",
        executionMode: "SUBMIT",
        dashboardReview: {
          ...acceptedReview,
          state: "FINAL_SUBMISSION_APPROVED",
          required: false,
          finalSubmissionApproved: true,
          reviewedFromStatus: "REVIEWED",
          finalSubmissionApprovedAt: approvedAt,
          submissionRequestId: requestId,
          approvalProof,
          contentApprovalProof,
          updatedAt: approvedAt,
        },
        [`auditLogs/${auditId}`]: {
          id: auditId,
          jobId: activeJob.id,
          action: "FINAL_SUBMISSION_APPROVED",
          actorName: actor?.name || "주문 운영자",
          actorEmail: actor?.email || "",
          detail: `${activeJob.sourceSystem} 실제 주문 확정 ${activeJob.report.totalRows}건을 승인했습니다. 요청번호 ${requestId}`,
          createdAt: approvedAt,
        },
        updatedAt: approvedAt,
      });
      setMessage("실제 주문 확정 요청을 등록했습니다. 회사 PC가 상품과 배송정보 및 제출 잠금을 다시 검증한 뒤 바로 제출합니다.");
      await loadJobs();
      await openJob(activeJob.id);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "주문 확정 요청 저장 오류");
    } finally {
      setLoading(false);
    }
  }

  function openVendorUpload(entry: BoardEntry) {
    pendingVendorTarget.current = { key: entry.key, channel: entry.channel, vendor: entry.vendor, method: entry.method };
    setVendorDialogKey(null);
    vendorInputRef.current?.click();
  }

  async function markVendorOrderDone(job: Job) {
    setLoading(true);
    try {
      await updateOrderJob(job.id, manualDonePatch(job, new Date()));
      setVendorNotice(`${job.filename}: 발주 완료로 표시했습니다.`);
      await loadJobs(true);
      if (activeJob?.id === job.id) await openJob(job.id);
    } catch (error) {
      setVendorNotice(error instanceof Error ? error.message : "완료 표시 저장 오류");
    } finally {
      setLoading(false);
    }
  }

  async function undoVendorOrderDone(job: Job) {
    setLoading(true);
    try {
      await updateOrderJob(job.id, manualDoneUndoPatch(job, new Date()));
      setVendorNotice(`${job.filename}: 완료 표시를 취소했습니다.`);
      await loadJobs(true);
      if (activeJob?.id === job.id) await openJob(job.id);
    } catch (error) {
      setVendorNotice(error instanceof Error ? error.message : "완료 표시 취소 오류");
    } finally {
      setLoading(false);
    }
  }

  async function markVendorNoOrder(item: BoardItem<Job>) {
    setLoading(true);
    try {
      await updateOrderOpsPaths(manualNoOrderPatch(item, new Date()));
      setVendorNotice(`${boardName(item.entry)}: 발주없음으로 표시했습니다.`);
      await loadJobs(true);
    } catch (error) {
      setVendorNotice(error instanceof Error ? error.message : "발주없음 표시 저장 오류");
    } finally {
      setLoading(false);
    }
  }

  async function undoVendorNoOrder(item: BoardItem<Job>) {
    setLoading(true);
    try {
      await updateOrderOpsPaths(manualNoOrderUndoPatch(item.key, new Date()));
      setVendorNotice(`${boardName(item.entry)}: 발주없음 표시를 취소했습니다.`);
      await loadJobs(true);
    } catch (error) {
      setVendorNotice(error instanceof Error ? error.message : "발주없음 표시 취소 오류");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const timeout = window.setTimeout(() => void loadJobs(), 0);
    return () => window.clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const interval = window.setInterval(() => void loadJobs(true), 15_000);
    return () => window.clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJob?.id]);

  const currentTitle = activeJob ? `${activeJob.orderKind === PARTS_ORDER_KIND ? PARTS_ORDER_LABEL + ' · ' : ''}${activeJob.filename}` : filename || "새 주문 파일";
  const sheetProblem = workbookProblem(activeJob ?? { filename, selectedSheet, sourceWorkbook, rows: previewRows });
  const activeAction = activeJob ? vendorAction(entryForJob(activeJob) ?? normalizeChannelName(activeJob.sourceSystem)) : null;
  const serverPrepareBlocked = Boolean(activeAction && !activeAction.serverPrepare) || isEcountJob(activeJob);
  const vendorDialogItem = vendorDialogKey ? vendorBoard(jobs, new Date(), vendorNoOrders).find((item) => item.key === vendorDialogKey) ?? null : null;
  const duplicateFiles = duplicateOrderFiles(activeJob ?? { filename, sourceSystem: previewRows[0]?.sourceSystem }, jobs);

  return (
    <main className={`ops-shell min-h-screen bg-[#e9ecf1] text-slate-900 ${viewMode === "orders" ? "ops-orders" : ""}`}>
      <aside className="ops-sidebar">
        <div className="flex items-center gap-3 px-3 pb-7 pt-2"><span className="flex h-9 w-9 items-center justify-center rounded-xl bg-blue-600 text-white"><ClipboardList className="h-5 w-5" /></span><span className="text-sm font-bold leading-5">Membership<span className="block text-xs font-medium text-slate-600">주문 운영</span></span></div>
        <MenuOrderEditor sections={menuSections} groups={orderChannelGroups} order={menuOrder} onSaved={setMenuOrder} />
        <nav className="space-y-1">
          {mergeMenuOrder(menuOrder.sections, menuSections.map(section => section.id)).map(id => menuSections.find(section => section.id === id)!).map((section) => <button key={section.id} onClick={() => { setViewMode(section.id); if (section.id === "orders") setShowOrderDetail(false); }} aria-current={viewMode === section.id ? "page" : undefined} className={`flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm transition ${viewMode === section.id ? "bg-blue-50 font-bold text-blue-700" : "text-slate-600 hover:bg-slate-100"}`}>{section.icon}{section.id === "orders" ? "주문 관리" : section.label}</button>)}
        </nav>
        <OrderChannelSidebar groupOrder={menuOrder.groups} selected={selectedChannel} onSelect={(channel) => { setSelectedChannel(channel); setViewMode("orders"); setShowOrderDetail(false); }} />
        <div className="mt-6 border-t border-[#d5dae1] px-3 pt-4 text-xs leading-5 text-slate-600">아마란스 직접 연동<span className="block text-slate-600">연결 준비 중 · 현재 엑셀 접수 지원</span></div>
      </aside>
      <div className="ops-content flex min-w-0 flex-col gap-4 p-3 sm:p-4 xl:p-5">
        {loginStop?.paused && <div role="alert" className="rounded-xl border-2 border-red-600 bg-red-50 p-4 text-red-950">
          <p className="text-lg font-bold">보필 자동 주문이 멈췄습니다</p>
          <p>멈춘 시각: {formatDateTime(loginStop.at)}</p>
          <p>{{ server_rejected: '보필몰에서 로그인을 거절했습니다.', stop_signal: '계정 잠금·실패 횟수 안내 또는 추가 인증이 감지되었습니다.', protocol_changed: '로그인 화면이나 응답 형식이 달라졌습니다.', verification_failed: '로그인 성공을 확인할 수 없습니다.' }[loginStop.reason] || '로그인 결과를 확인할 수 없습니다.'}</p>
          <p className="my-2">보필몰에 직접 로그인해 비밀번호를 확인하세요. 필요하면 회사 PC에 새 비밀번호를 등록하세요. 새 값은 다음 작업에서 읽으므로 감시기를 재시작할 필요가 없습니다. 대기 작업은 그대로 보관됩니다.</p>
          <Button disabled={resumingLogin || !!loginStop.resumeRequest} onClick={async () => {
            if (!window.confirm('보필몰 직접 로그인과 회사 PC 비밀번호 등록을 확인했습니까? 자동 주문을 다시 켭니다.')) return;
            setResumingLogin(true);
            try { await resumeLoginStop(loginStop.id); setMessage('다시 켜기를 요청했습니다. 회사 PC가 확인하면 대기 작업을 이어갑니다.'); await loadJobs(true); }
            catch { setMessage('다시 켜기 요청을 저장하지 못했습니다. 허용 계정과 정지 상태를 확인하세요.'); }
            finally { setResumingLogin(false); }
          }}>{loginStop.resumeRequest ? '회사 PC 확인 대기' : '다시 켜기'}</Button>
        </div>}
        {scheduleError && <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-3 text-red-900">{scheduleError} 예약 준비를 보류합니다. <button className="underline" onClick={() => void refreshSchedule()}>다시 불러오기</button></div>}
        <RetentionNotice jobs={jobs} status={retentionStatus} centerQueue={retentionCheck.centerQueue} now={retentionCheck.now} />
        <header className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-3">
            <div>
              <p className="mb-1.5 text-xs font-medium tracking-wide text-slate-600">MEMBERSHIP / OPERATIONS</p>
              <h1 className="text-3xl font-bold tracking-tight">{viewMode === "orders" ? "주문 관리" : appSections.find((section) => section.id === viewMode)?.label}</h1>
              <p className="mt-2 text-sm text-slate-600">{viewMode === "overview" ? "발주 접수부터 명세서 검수·입출고 등록까지, 전체 업무 흐름을 확인하세요." : viewMode === "inventory" ? "검수한 명세서를 근거로 아마란스에 입고·출고를 등록하는 마지막 단계입니다." : viewMode === "schedule" ? "업체별 발주·접수 마감과 발주 방식을 관리합니다." : "채널별 주문을 확인하고 검증 결과에 따라 승인하세요."}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <WorkerHeartbeatBadge status={workerStatus} />
            <Button variant="outline" onClick={() => void loadJobs()} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              새로고침
            </Button>
            <Button onClick={() => inputRef.current?.click()} disabled={loading}>
              <Upload className="h-4 w-4" />
              주문 엑셀 업로드
            </Button>
            <input
              ref={inputRef}
              className="hidden"
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void handleFile(file);
                event.currentTarget.value = "";
              }}
            />
            <input
              ref={vendorInputRef}
              className="hidden"
              type="file"
              aria-label="업체 발주서 업로드"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={(event) => {
                const file = event.target.files?.[0];
                const target = pendingVendorTarget.current;
                pendingVendorTarget.current = null;
                if (file && target) void handleFile(file, target);
                event.currentTarget.value = "";
              }}
            />
          </div>
        </header>

        <div>
          <div className="min-w-0 space-y-4">
            {viewMode !== "inventory" && viewMode !== "schedule" ? <section className="ops-metrics grid grid-cols-2 gap-2 md:grid-cols-4">
              <MetricCard icon={<FileSpreadsheet />} label="전체 주문" value={summary.total} />
              <MetricCard icon={<CheckCircle2 />} label="검증 완료" value={summary.ready} tone="ready" />
              <MetricCard icon={<PauseCircle />} label="확인 필요" value={summary.hold} tone="hold" />
              <MetricCard icon={<AlertCircle />} label="실패" value={summary.failed} tone="failed" />
            </section> : null}

        {viewMode === "schedule" ? <ScheduleSettingsPage settings={scheduleSettings} jobs={jobs} onSaved={scheduleSaved} reload={() => void refreshSchedule()} unavailable={!!scheduleError} /> : viewMode === "overview" ? (
          <OverviewPage jobs={jobs} noOrders={vendorNoOrders} onOpenJob={(id) => { setViewMode("orders"); void openJob(id); }} onOpenInventory={() => setViewMode("inventory")} onSelectVendor={(key) => { setVendorNotice(""); setVendorDialogKey(key); }} onToggleNoOrder={(item) => { if (item.status === BOARD_STATUS.NO_ORDER) void undoVendorNoOrder(item); else void markVendorNoOrder(item); }} onOpenRuns={() => setViewMode("runs")} onOpenCenterQueue={() => setViewMode("center-queue")} onJobsChanged={() => loadJobs(true)} />
        ) : viewMode === "ims-mail" ? (
          <ImsMailPage />
        ) : viewMode === "center-queue" ? (
          <CenterOrderQueue jobs={jobs} onOpenJob={id => { setViewMode("orders"); void openJob(id); }} onChanged={() => loadJobs(true)} />
        ) : viewMode === "inventory" ? (
          <InventoryRegistrationPage />
        ) : viewMode === "calendar" ? (
          <OperationsCalendar
            jobs={jobs}
            monthDate={calendarMonth}
            selectedDateKey={selectedDateKey}
            onMonthChange={setCalendarMonth}
            onSelectedDateChange={setSelectedDateKey}
            onOpenJob={(id) => {
              setViewMode("orders");
              void openJob(id);
            }}
          />
        ) : viewMode === "orders" ? (
          <section className="min-w-0">
            {message ? <div role="status" className="mb-3 rounded-lg border border-amber-200 bg-[#fff8e6] px-3 py-2 text-sm text-slate-800">{message}</div> : null}
            <aside ref={orderListRef} tabIndex={-1} hidden={showOrderDetail} aria-label="주문 작업 목록" className="min-w-0 overflow-hidden rounded-xl border border-[#d5dae1] bg-white">
            <div className="order-list-tools border-b border-[#d5dae1] p-3">
              <div className="flex gap-4 border-b border-slate-100 pb-3">{[{id:"all",label:"전체 주문"},{id:"pending",label:"승인·실행 대기"},{id:"completed",label:"주문 완료"}].map((filter) => <button key={filter.id} onClick={() => setJobFilter(filter.id)} className={`pb-2 text-sm ${jobFilter === filter.id ? "border-b-2 border-blue-600 font-bold text-blue-700" : "text-slate-600"}`}>{filter.label}</button>)}</div>
              <div className="relative mt-4"><Search className="absolute left-3 top-3 h-4 w-4 text-slate-600" /><Input aria-label="주문 검색" className="pl-9" placeholder="파일명, 주문번호, 상품, 수취인 검색" value={jobSearch} onChange={(event) => setJobSearch(event.target.value)} /></div>
              <p className="mt-3 text-xs text-slate-600">{selectedChannel || "전체 채널"} · {visibleJobs.length}개 작업</p>
              <select aria-label="주문 채널 필터" className="mt-3 w-full rounded-lg border border-[#d5dae1] bg-white p-2 text-sm text-slate-600 lg:hidden" value={selectedChannel || ""} onChange={(event) => setSelectedChannel(event.target.value || null)}><option value="">전체 채널</option>{orderChannelGroups.map((group) => <optgroup key={group.title} label={group.title}>{group.items.map((channel) => <option key={channel} value={channel}>{channel}</option>)}</optgroup>)}</select>
            </div>
            {partsJobs.length ? <section aria-label={PARTS_ORDER_LABEL} className="border-b border-amber-200 bg-amber-50 p-3">
              <h3 className="text-sm font-semibold">{PARTS_ORDER_LABEL}</h3>
              <p className="mt-1 text-xs text-amber-900">보류 · 자동 준비·제출 제외 · {partsJobs.length}개 작업</p>
              {partsJobs.map(job => <button key={job.id} className="mt-3 block w-full rounded-lg border border-amber-200 bg-white p-3 text-left text-sm" onClick={() => void openJob(job.id)}>{job.filename}<span className="mt-1 block text-xs text-slate-600">{job.totalRows}행 · 보류</span></button>)}
            </section> : null}
            {selectedJobs.length ? (
              <div role="region" aria-label="선택한 주문 작업" className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-200 bg-blue-50 px-3 py-2 text-sm">
                <span className="font-medium text-slate-800">{selectedJobs.length}개 선택됨 · <button type="button" onClick={() => setDeleteDialogOpen(true)} disabled={loading} className="font-semibold text-red-700 underline disabled:opacity-50">선택 삭제</button></span>
                <button type="button" onClick={() => setSelectedJobIds(new Set())} className="text-xs text-slate-600 underline">선택 해제</button>
              </div>
            ) : null}
            <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>선택한 주문 작업 {selectedJobs.length}개를 삭제할까요?</AlertDialogTitle>
                  <AlertDialogDescription>작업 기록을 지우고 센터 예약 상품은 대기열로 돌립니다. 감사 기록과 주문 원장은 그대로 남습니다. 제출 기록이 있는 작업은 지워지지 않습니다.</AlertDialogDescription>
                </AlertDialogHeader>
                <ul className="max-h-40 space-y-1 overflow-auto rounded-md bg-slate-50 p-3 text-sm">{selectedJobs.map((job) => <li key={job.id} className="break-all">{job.filename}</li>)}</ul>
                <AlertDialogFooter>
                  <AlertDialogCancel>취소</AlertDialogCancel>
                  <AlertDialogAction disabled={loading || selectedJobs.length === 0} onClick={() => void deleteSelectedJobs()}>삭제</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            <div className="order-job-list max-h-[60vh] overflow-auto">
              {visibleJobs.length === 0 ? (
                <div className="rounded-md border border-dashed border-slate-300 p-4 text-sm text-slate-600">
                  조건에 맞는 주문 작업이 없습니다.
                </div>
              ) : (
                <Table><TableHeader><TableRow><TableHead className="w-10"><input type="checkbox" aria-label="보이는 주문 작업 전체 선택" className="h-4 w-4 accent-blue-600 disabled:cursor-not-allowed" disabled={selectAll.selectable === 0} checked={selectAll.checked} ref={(element) => { if (element) element.indeterminate = selectAll.indeterminate; }} onChange={() => setSelectedJobIds((prev) => toggleSelectAll(visibleJobs, prev))} /></TableHead><TableHead>주문 작업</TableHead><TableHead>채널</TableHead><TableHead>건수</TableHead><TableHead>상태</TableHead></TableRow></TableHeader><TableBody>{visibleJobs.map((job) => <TableRow key={job.id} data-state={activeJob?.id === job.id ? "selected" : undefined} className={activeJob?.id === job.id ? "bg-blue-50/80" : "hover:bg-slate-50"}><TableCell className="w-10"><span title={jobDeleteBlock(job) ?? undefined}><input type="checkbox" aria-label={`${job.filename} 선택`} className="h-4 w-4 accent-blue-600 disabled:cursor-not-allowed" disabled={Boolean(jobDeleteBlock(job))} checked={selectedJobIds.has(job.id)} onChange={() => toggleJobSelection(job.id)} /></span></TableCell><TableCell className="max-w-[280px] whitespace-normal"><button onClick={() => void openJob(job.id)} className="w-full text-left"><span className="line-clamp-2 text-sm font-medium leading-6">{job.filename}</span><span className="mt-1 block text-sm font-medium tabular-nums text-slate-600">{formatDateTime(job.updatedAt)}</span></button></TableCell><TableCell><span className="rounded-md bg-slate-100 px-2 py-1 text-xs text-slate-600">{job.sourceSystem || "미지정"}</span></TableCell><TableCell>{job.totalRows}</TableCell><TableCell><button aria-label={`${job.filename} 상세 열기`} onClick={() => void openJob(job.id)}><Badge className={statusClass(job.status)}>{statusLabel(job.status)}</Badge></button>{isRecipientPurged(job) ? <span className="mt-1 block text-xs text-slate-600">{RECIPIENT_PURGED_LABEL}</span> : null}</TableCell></TableRow>)}</TableBody></Table>
              )}
            </div>
            </aside>

            <section ref={orderDetailRef} tabIndex={-1} hidden={!showOrderDetail} aria-label="주문 상세" className="min-w-0 overflow-hidden rounded-xl border border-[#d5dae1] bg-white">
            <div className="flex items-center gap-3 border-b border-[#d5dae1] px-3 py-2">
              <Button size="sm" variant="outline" onClick={() => setShowOrderDetail(false)}>← 주문 목록</Button>
              <span className="text-xs text-slate-600">목록과 상세를 전체 폭으로 표시합니다.</span>
            </div>
            <div className="flex flex-col gap-3 border-b border-[#d5dae1] p-4 xl:flex-row xl:items-center xl:justify-between">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="w-full text-xs font-semibold tracking-wide text-slate-600">주문 상세</p>
                  <h2 className="break-all text-base font-semibold leading-7">{currentTitle}</h2>
                  {activeJob ? (
                    <><Badge className={statusClass(activeJob.status)}>{statusLabel(activeJob.status)}</Badge>{isRecipientPurged(activeJob) ? <Badge className="border-slate-300 bg-slate-100 text-slate-700">{RECIPIENT_PURGED_LABEL}</Badge> : null}</>
                  ) : previewRows.length ? (
                    <Badge className="border-sky-200 bg-sky-50 text-sky-700">저장 전 미리보기</Badge>
                  ) : null}
                </div>
                <p className="mt-1 text-sm text-slate-600">
                  보필은 1단계 업로드·저장 → 자동 금액 확인 → 2단계 주문하기입니다. 결과에 이상이 없으면 승인 코드를 한 번 입력해 주문하세요.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => downloadCsv(rows, currentTitle)} disabled={!rows.length}>
                  <Download className="h-4 w-4" />
                  리포트 다운로드
                </Button>
                {activeJob ? <AlertDialog><AlertDialogTrigger asChild><Button variant="outline" disabled={loading || ["QUEUED", "RUNNING", "SUBMIT_QUEUED", "COMPLETED"].includes(activeJob.status)}>작업 삭제</Button></AlertDialogTrigger><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>이 작업을 삭제할까요?</AlertDialogTitle><AlertDialogDescription>제출 이력이 없는 작업을 삭제하고 포함된 센터 상품을 대기열로 돌립니다. 제출 결과 확인이 필요한 작업은 삭제할 수 없습니다.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>유지</AlertDialogCancel><AlertDialogAction onClick={() => void deleteActiveJob()}>작업 삭제</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog> : null}
                {!activeJob && sourceWorkbook ? (
                  <Button onClick={() => void saveJob()} disabled={loading || Boolean(sheetProblem)}>
                    {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                    클라우드 저장
                  </Button>
                ) : (
                  <><Button variant="outline" onClick={() => void queueExecution(true)} disabled={Boolean(scheduleError) || isPartsOrder(activeJob) || serverPrepareBlocked || Boolean(sheetProblem) || process.env.NEXT_PUBLIC_ENABLE_ORDER_PREPARATION_SCHEDULING !== "true" || !activeJob || !nextPreparation(activeJob.sourceSystem) || ["QUEUED", "RUNNING", "SUBMIT_QUEUED", "COMPLETED"].includes(activeJob.status) || loading}>시간표로 준비 예약 (기본 꺼짐)</Button>
                  <Button variant="outline" onClick={() => void queueExecution()} disabled={isPartsOrder(activeJob) || serverPrepareBlocked || Boolean(sheetProblem) || !activeJob || ["QUEUED", "RUNNING", "SUBMIT_QUEUED", "COMPLETED"].includes(activeJob.status) || loading}>
                    <PlayCircle className="h-4 w-4" />
                    {activeJob?.report || activeJob?.lastReport ? "금액 확인 다시 실행" : "금액 확인 실행"}
                  </Button></>
                )}
              </div>
            </div>

            {!activeJob && sourceWorkbook ? <WorkbookSheetPicker source={sourceWorkbook} selectedSheet={selectedSheet} disabled={loading} onSelect={(sheet) => { if (uploadWorkbook && !loading) selectUploadSheet(uploadWorkbook, filename, sheet, uploadTarget); }} /> : null}
            {activeJob && isRecipientPurged(activeJob) ? <RecipientPurgedNotice job={activeJob} /> : activeJob ? <div className="border-b border-[#d5dae1] px-4 py-3 text-sm">처리 시트: {activeJob.selectedSheet || "미선택"}{activeJob.sourceWorkbook?.sheets.some(sheet => sheet.state !== "visible") ? " · 숨김 시트 있음 (처리 제외)" : ""}{sheetProblem ? <p role="alert" className="mt-2 text-amber-800">{sheetProblem}</p> : null}</div> : null}
            {duplicateFiles.length ? <div role="alert" className="border-b border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">같은 날짜·같은 업체의 발주서가 이미 {duplicateFiles.length}개 있습니다. 수정본·추가본인지 확인해 주세요. 자동 차단하지 않습니다.<ul className="mt-2 list-inside list-disc">{duplicateFiles.map((job) => <li key={job.id}>{job.filename}</li>)}</ul></div> : null}

            {!activeJob && uploadTarget ? <p className="border-b border-[#d5dae1] bg-emerald-50/60 px-4 py-3 text-sm text-emerald-900">업체 카드에서 올린 발주서: {uploadTarget.channel} · {vendorAction(uploadTarget.channel)?.label ?? uploadTarget.method} · 저장하면 이 업체 회차의 오늘 발주로 표시됩니다.</p> : null}
            {activeJob && activeAction?.manualDone ? <div className="border-b border-[#d5dae1] p-4">{vendorNotice ? <p className="mb-3 rounded-lg bg-[#fff8e6] px-3 py-2 text-sm text-slate-800">{vendorNotice}</p> : null}<VendorOrderActions job={activeJob} loading={loading} onNotice={setVendorNotice} onMarkDone={(job) => void markVendorOrderDone(job)} onUndoDone={(job) => void undoVendorOrderDone(job)} /></div> : null}
            {ecountView ? <EcountOrderPanel view={ecountView} saved={Boolean(activeJob)} /> : null}
            {activeJob?.scheduledPreparation ? <p className="border-b border-[#d5dae1] px-4 py-3 text-sm text-slate-600">준비 예약: {formatDateTime(activeJob.scheduledPreparation.runAt)} · 접수마감: {formatDateTime(activeJob.scheduledPreparation.receiptDeadlineAt)} · 실제 제출은 검토·최종 승인 후 실행</p> : null}

            <Tabs defaultValue="rows" className="p-4">
              <TabsList>
                <TabsTrigger value="rows">주문 행</TabsTrigger>
                <TabsTrigger value="review">금액 확인 결과</TabsTrigger>
                <TabsTrigger value="policy">실행 정책</TabsTrigger>
                <TabsTrigger value="audit">작업 로그</TabsTrigger>
              </TabsList>
              <TabsContent value="rows" className="mt-4">
                <OrderRowsPanel rows={rows} />
              </TabsContent>
              <TabsContent value="review" className="mt-4">
                {activeJob?.lastReport && !activeJob.report ? <section aria-label="이전 처리 결과" className="mb-4 rounded-lg border border-[#d5dae1] p-4"><h3 className="font-semibold">이전 처리 결과 (센터 복귀·제외 전, 읽기 전용)</h3><p className="my-2 text-sm text-slate-600">이 결과는 승인에 사용할 수 없습니다. 사유를 확인한 뒤 남은 행의 금액 확인을 다시 실행해 주세요.</p><ul className="space-y-2 text-sm">{activeJob.lastReport.details.map((detail, index) => <li key={`${detail.lineNo}-${index}`}>{detail.lineNo}행 · {statusLabel(detail.status)} · {detail.reason}</li>)}</ul></section> : null}
                {activeJob?.rows?.some(row => row.centerQueueId) ? <div className="mb-4 space-y-2 rounded-lg border border-amber-200 p-4"><h3 className="font-semibold">함께 포함한 센터 발주</h3>{recipientDisplayRows<OrderRow>(activeJob).filter(row => row.centerQueueId).map(row => <div key={row.centerQueueId} className="flex flex-wrap items-center justify-between gap-2 text-sm"><span>{row.productName} · {row.quantity}개 · {row.recipientName} · {row.sourceFile} {row.sourceLineNo}행</span><Button variant="outline" disabled={loading || !["READY", "HOLD", "FAILED", "AWAITING_REVIEW", "REVIEWED"].includes(activeJob.status)} onClick={() => void removeCenter(row.centerQueueId!)}>빼고 대기열로 돌리기</Button></div>)}</div> : null}
                <WorkerReviewPanel
                  job={activeJob}
                  loading={loading}
                  onDecision={(decision) => void reviewWorkerResult(decision)}
                  onFinalSubmit={(approvalCode) => void queueFinalSubmission(approvalCode.trim())}
                />
              </TabsContent>
              <TabsContent value="policy" className="mt-4">
                <div className="grid gap-3 md:grid-cols-3">
                  <PolicyCard title="검증" text="필수값, 수량, 연락처, 주소, 상품 구분, 예상가 형식을 먼저 확인합니다." />
                  <PolicyCard title="승인" text="검증 완료 건만 실행 대기 상태로 넘깁니다. 실패·보류 행은 리포트에 남습니다." />
                  <PolicyCard title="제출" text="이로움 로그인, 장바구니 추가, 주문 확정은 별도 실행 에이전트와 사용자 승인 후 처리합니다." />
                </div>
              </TabsContent>
              <TabsContent value="audit" className="mt-4">
                <AuditLogPanel job={activeJob} />
              </TabsContent>
            </Tabs>
            </section>
          </section>
        ) : viewMode === "channels" ? (
          <ChannelsPage />
        ) : viewMode === "mapping" ? (
          <MappingPage />
        ) : viewMode === "exceptions" ? (
          <ExceptionsPage
            jobs={jobs}
            onOpenJob={(id) => {
              setViewMode("orders");
              void openJob(id);
            }}
          />
        ) : viewMode === "runs" ? (
          <RunsPage />
        ) : viewMode === "reports" ? (
          <ReportsPage jobs={jobs} />
        ) : viewMode === "membership" ? (
          <MembershipPage />
        ) : (
          <SettingsPage />
            )}
          </div>
        </div>
      </div>
      <VendorOrderDialog
        item={vendorDialogItem}
        loading={loading}
        notice={vendorNotice}
        onClose={() => setVendorDialogKey(null)}
        onUpload={openVendorUpload}
        onOpenJob={(id) => { setVendorDialogKey(null); setViewMode("orders"); void openJob(id); }}
        onNotice={setVendorNotice}
        onMarkDone={(job) => void markVendorOrderDone(job)}
        onUndoDone={(job) => void undoVendorOrderDone(job)}
        onNoOrder={(item) => void markVendorNoOrder(item)}
        onUndoNoOrder={(item) => void undoVendorNoOrder(item)}
      />
    </main>
  );
}

// 수령인 정보를 지운 작업. 주문 기록(주문번호·날짜·건수·상품·금액·승인)만 남아 있고 다시 주문·승인할 수 없다.
function RecipientPurgedNotice({ job }: { job: Job }) {
  return (
    <div role="status" className="border-b border-slate-300 bg-slate-100 px-4 py-3 text-sm text-slate-800">
      <p className="font-semibold">{RECIPIENT_PURGED_LABEL}</p>
      <p className="mt-1">삭제 시각 {formatDateTime(job.recipientPurge?.purgedAt ?? "")}{job.recipientPurge?.completedAt ? ` · 주문 완료 ${formatDateTime(job.recipientPurge.completedAt)}` : ""}. 수령인 이름·연락처·주소·메모는 되돌릴 수 없게 지웠고 주문번호·날짜·건수·상품·금액·승인 기록만 남겼습니다.</p>
      <p className="mt-1">{RECIPIENT_PURGED_BLOCK}</p>
    </div>
  );
}

// 90일이 지났지만 자동 삭제하지 않고 남긴 작업의 건수. 사람이 상태를 확인해야 한다.
// 센터 대기열을 읽지 못하면 센터 포함 작업은 완료를 확인할 수 없어 보존(확인 필요)으로 센다. 감시기도 같은 규칙으로 지우지 않는다.
function RetentionNotice({ jobs, status, centerQueue, now }: { jobs: Job[]; status: RetentionStatus | null; centerQueue: Record<string, unknown> | null; now: number }) {
  const summary = useMemo(() => retentionSummary({ jobs: Object.fromEntries(jobs.map((job) => [job.id, job])), ...(centerQueue ? { "center-queue": centerQueue } : {}) }, now), [jobs, centerQueue, now]);
  if (!summary.keptTotal) return null;
  const reasons = (Object.keys(RETENTION_KEEP_LABELS) as RetentionKeepReason[]).filter((key) => summary.kept[key] > 0);
  return (
    <div role="status" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
      <p className="font-semibold">완료 후 90일 수령인 정보 자동 삭제에서 제외한 작업 {summary.keptTotal}건 · 상태를 확인해 주세요</p>
      <ul className="mt-1 list-inside list-disc">{reasons.map((key) => <li key={key}>{RETENTION_KEEP_LABELS[key]}: {summary.kept[key]}건</li>)}</ul>
      <p className="mt-1 text-xs text-amber-900">확인 전에는 수령인 정보를 지우지 않습니다.{status?.lastRunAt ? ` 회사 PC 마지막 자동 정리 ${formatDateTime(status.lastRunAt)} · 삭제 ${status.purged ?? 0}건${status.mode === "preview" ? " (미리보기)" : ""}` : ""}</p>
    </div>
  );
}

function AuditLogPanel({ job }: { job: Job | null }) {
  if (!job) {
    return (
      <EmptyPanel
        title="저장 후 로그가 남습니다"
        text="주문 파일을 클라우드에 저장하면 접수자, 처리자, 상태 변경 이력이 작업 로그로 기록됩니다."
      />
    );
  }

  const logs = Array.isArray(job.auditLogs) ? job.auditLogs : Object.values(job.auditLogs ?? {});

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
      <aside className="rounded-lg border border-[#d5dae1] bg-slate-50 p-4">
        <h3 className="font-semibold">작업자 요약</h3>
        <div className="mt-3 space-y-3 text-sm">
          <WorkerSummary label="접수자" name={job.createdByName} email={job.createdByEmail} date={job.createdAt} />
          <WorkerSummary label="최근 작업자" name={job.updatedByName} email={job.updatedByEmail} date={job.updatedAt} />
        </div>
      </aside>

      <div className="rounded-lg border border-[#d5dae1] bg-white">
        <div className="border-b border-[#d5dae1] p-4">
          <h3 className="font-semibold">주문 작업 로그</h3>
          <p className="mt-1 text-sm text-slate-600">저장, 상태 변경, 승인, 제출 같은 주문 관련 행동을 시간순으로 남깁니다.</p>
        </div>
        <div className="divide-y divide-slate-200">
          {logs.length ? (
            logs.map((log) => <AuditLogItem key={log.id} log={log} />)
          ) : (
            <p className="p-4 text-sm text-slate-600">아직 기록된 작업 로그가 없습니다.</p>
          )}
        </div>
      </div>
    </div>
  );
}

// 화면과 클릭 처리에서 같은 조건으로 승인 가능 여부를 확인한다.
// 회사 PC 감시기의 마지막 응답 시각. 3분 넘게 기록이 없으면 빨간색으로 알린다.
function WorkerHeartbeatBadge({ status }: { status: { lastSeenAt?: string; state?: string } | null }) {
  const view = workerHeartbeatView(status);
  const tone = view.tone === "ok" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : view.tone === "stale" ? "border-red-200 bg-red-50 text-red-700" : "border-slate-200 bg-white text-slate-600";
  return (
    <span role="status" title={status?.lastSeenAt ? `마지막 응답 ${formatDateTime(status.lastSeenAt)}` : "회사 PC 감시기 응답 기록이 없습니다."}
      className={`inline-flex max-w-full items-center rounded-full border px-3 py-1.5 text-xs font-semibold ${tone}`}>
      {view.label}
    </span>
  );
}

function submissionProblem(job: Job, now = Date.now()): string | null {
  if (isRecipientPurged(job)) return RECIPIENT_PURGED_BLOCK;
  const ecountBlock = ecountSubmissionBlock(job);
  if (ecountBlock) return ecountBlock;
  const report = job.report;
  if (!["보필", "이로움", "THK", "THKC", "eroum"].includes(job.sourceSystem ?? "")) return "실제 주문은 보필·이로움만 가능합니다. 다른 업체의 제출은 잠겨 있습니다.";
  if (!report || !["AWAITING_REVIEW", "REVIEWED"].includes(job.status)) return "최신 금액 확인 결과를 기다려 주세요.";
  // 이로움은 배송지마다 상품 1~30행(배송지 여러 곳 가능, 12-29·12-31). 워커가 원본 행으로 같은 규칙을 다시 검사한다.
  if (job.sourceSystem !== "보필") { const scopeProblem = eroumDestinationProblem(job); if (scopeProblem) return scopeProblem; }
  if (job.status === "REVIEWED" && job.dashboardReview?.decision !== "ACCEPTED") return "검토 수락 기록을 확인할 수 없습니다. 금액 확인을 다시 실행해 주세요.";
  if (report.holdRows > 0 || report.failedRows > 0 || report.details.some(detail => ["HOLD", "FAILED"].includes(detail.status))) return `보류 ${report.holdRows}건·실패 ${report.failedRows}건이 있어 주문할 수 없습니다. 아래 행별 사유를 확인해 주세요.`;
  const finishedAt = Date.parse(report.finishedAt);
  if (!Number.isFinite(finishedAt) || now - finishedAt > 30 * 60 * 1000) return "주문하기 전 최신 금액 확인이 필요합니다. 금액 확인 다시 실행을 눌러 주세요.";
  if (!report.canSubmit || report.totalRows < 1 || report.successRows !== report.totalRows || (report.totalRows !== 1 && report.transport !== "HTTP")) return "모든 상품의 금액·배송정보 확인이 완료되지 않았습니다. 행별 사유를 확인하고 금액 확인을 다시 실행해 주세요.";
  // 사람이 본 1단계 결제금액·배송비를 승인 증명에 묶는다. 워커도 같은 규칙으로 2단계 주문서 금액과 대조한다.
  const amountProblem = approvalAmountProblem(job);
  if (amountProblem) return amountProblem;
  return null;
}

function WorkerReviewPanel({
  job,
  loading,
  onDecision,
  onFinalSubmit,
}: {
  job: Job | null;
  loading: boolean;
  onDecision: (decision: "ACCEPTED" | "ON_HOLD") => void;
  onFinalSubmit: (approvalCode: string) => void;
}) {
  const [approvalCode, setApprovalCode] = useState("");
  const [currentTime, setCurrentTime] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setCurrentTime(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);
  if (job && ["QUEUED", "RUNNING", "SUBMIT_QUEUED"].includes(job.status)) {
    return (
      <EmptyPanel
        title={job.executionMode === "SUBMIT" ? "실제 주문 확정을 처리하고 있습니다" : "회사 PC가 금액을 확인하고 있습니다"}
        text={job.executionMode === "SUBMIT"
          ? `배송정보와 상품을 다시 확인한 뒤 ${job.sourceSystem}에 주문을 제출합니다. 이전 준비 결과는 새 실행이 끝나면 교체됩니다.`
          : "이전 결과는 새 실행의 승인에 사용할 수 없습니다. 처리가 끝나면 이 화면에 최신 결과가 표시됩니다."}
      />
    );
  }

  if (isEcountJob(job)) {
    return <EmptyPanel title="이카운트 주문 저장 기능은 준비 중입니다" text="이카운트 업체 작업은 주문서 내용 확인용으로만 저장됩니다. 금액 확인·검토 수락·주문 확정은 아직 사용할 수 없습니다. 위의 주문서 미리보기에서 보류 사유를 확인하세요." />;
  }

  if (!job?.report) {
    return (
      <EmptyPanel
        title="금액 확인 결과가 아직 없습니다"
        text="금액 확인을 실행하면 상품·수량·수취인·배송지와 처리 결과, 예외 사유가 이 화면에 표시됩니다. 보필은 발주서를 저장하면 자동으로 시작합니다."
      />
    );
  }

  const report = job.report;
  const review = job.dashboardReview;
  const alreadyReviewed = ["ACCEPTED", "ON_HOLD", "FINAL_SUBMISSION_APPROVED", "COMPLETED"].includes(review?.state ?? "");
  const blockedReason = submissionProblem(job, currentTime);
  const submissionEligible = !blockedReason;
  const submissionInProgress = job.status === "SUBMIT_QUEUED" || (job.status === "RUNNING" && job.executionMode === "SUBMIT");
  const submissionCompleted = job.status === "COMPLETED";
  const displayRows = recipientDisplayRows<OrderRow>(job);
  const shippingRows = report.details
    .filter((detail) => (detail.shippingNotes?.length ?? 0) > 0)
    .map((detail) => ({ detail, row: displayRows.find((candidate) => candidate.lineNo === detail.lineNo) }));

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <OverviewCard label="총 주문 행" value={report.totalRows} />
        <OverviewCard label="준비 성공" value={report.successRows} />
        <OverviewCard label="실패" value={report.failedRows} />
        <OverviewCard label="보류" value={report.holdRows} />
        <OverviewCard label="출고 확인 필요" value={shippingRows.length} />
      </div>
      {shippingRows.length ? (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
          <h3 className="font-semibold text-amber-900">출고 확인 필요 {shippingRows.length}건</h3>
          <p className="mt-1 text-sm text-amber-900/80">이로움 상품 화면에 출고지연·출고 예정일·일정 확인 중 같은 안내가 있는 주문입니다. 주문 준비는 끝났지만 납기를 확인하세요.</p>
          <div className="mt-3 overflow-hidden rounded-md border border-amber-200 bg-white">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-16">행</TableHead>
                  <TableHead>주문번호</TableHead>
                  <TableHead>상품 / 옵션</TableHead>
                  <TableHead>수취인</TableHead>
                  <TableHead>출고 안내</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shippingRows.map(({ detail, row }) => (
                  <TableRow key={`ship-${detail.lineNo}`}>
                    <TableCell>{detail.lineNo}</TableCell>
                    <TableCell>{row?.orderId || "-"}</TableCell>
                    <TableCell className="whitespace-normal">
                      {row?.productName || "-"}
                      {row?.option ? <div className="text-xs text-slate-600">옵션: {row.option}</div> : null}
                    </TableCell>
                    <TableCell>{row?.recipientName || "-"}</TableCell>
                    <TableCell className="whitespace-normal">
                      <div className="flex flex-wrap gap-1">
                        {(detail.shippingNotes ?? []).map((note) => (
                          <Badge key={note} className="border-amber-300 bg-amber-100 text-amber-900">{note}</Badge>
                        ))}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : null}
      <div className="rounded-lg border border-[#d5dae1] bg-white p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="font-semibold">금액 확인 상세</h3>
            <p className="mt-1 text-sm text-slate-600">{job.sourceSystem} 확인 {formatDateTime(report.finishedAt)}</p>
            <p className="mt-1 text-sm text-slate-700">
              {submissionCompleted
                ? `${job.sourceSystem} 주문 제출 완료${report.submittedRows ? ` · ${report.submittedRows}건` : ""}`
                : submissionInProgress
                  ? "운영자가 승인한 실제 주문 확정을 회사 PC가 처리하고 있습니다."
                  : "금액 확인 결과와 배송정보를 확인한 뒤 주문하기에서 승인 코드를 한 번 입력하세요. 검토 수락과 최종 승인이 함께 기록됩니다."}
            </p>
            <details className="mt-1 text-xs text-slate-500">
              <summary className="cursor-pointer select-none">실행 정보</summary>
              <p className="mt-1">실행기 {report.workerId} · 시작 {formatDateTime(report.startedAt)} · 종료 {formatDateTime(report.finishedAt)}{report.transport ? ` · 방식 ${report.transport}` : ""}</p>
              {report.transport === "HTTP" ? <p className="mt-0.5">배송지는 신규 입력 · 최종 금액·결제 검증 전에는 제출 잠금</p> : null}
            </details>
          </div>
          {alreadyReviewed ? (
            <Badge className={review?.state === "ON_HOLD" ? statusClass("HOLD") : statusClass("REVIEWED")}>
              {review?.state === "ON_HOLD" ? "운영자 보류" : submissionCompleted ? "주문 확정 완료" : "운영자 수락 완료"}
            </Badge>
          ) : (
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => onDecision("ON_HOLD")} disabled={loading}>
                보류
              </Button>
            </div>
          )}
        </div>
        {report.details.length ? (
          <div className="mt-4 min-w-0 space-y-3">
            {reviewGroups(report.details, displayRows).map((group) => {
              const grouped = group.orderGroup !== null;
              const card = reviewCardView(group);
              const { header } = card;
              const showAmount = grouped || group.amounts !== null || group.amountConflict;
              return (
                <section key={group.key} className="min-w-0 overflow-hidden rounded-lg border border-[#c5ced9]">
                  <div className="space-y-0.5 border-b border-[#c5ced9] bg-slate-100 px-3 py-2 text-sm [overflow-wrap:anywhere]">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h4 className="font-semibold">{grouped ? `배송지 묶음 ${group.orderGroup}` : "개별 주문"}</h4>
                      <Badge className={statusClass(group.status)}>{group.status === "READY" ? "검증 완료" : group.status === "HOLD" ? "보류" : "실패"}</Badge>
                      {group.entries.length > 1 ? <span className="text-xs text-slate-500">{group.entries.length}행</span> : null}
                      <span className="font-medium">{header.name || "수취인 미확인"}</span>
                      <span className="text-slate-600">{header.phone || "연락처 없음"}</span>
                      {showAmount ? (
                        <span className="ml-auto flex flex-wrap items-baseline justify-end gap-x-2">
                          {group.amountConflict ? (
                            <span className="font-semibold text-rose-700">보고 금액 불일치 · 확인 필요</span>
                          ) : (
                            <>
                              <span className="font-semibold">결제금액 {formatWon(group.amounts?.total)}</span>
                              <span className="text-xs text-slate-500">{shippingFeeLabel(group.amounts?.fee)}</span>
                              {group.amounts?.installation !== undefined ? <span className="text-xs text-slate-500">설치비 {formatWon(group.amounts.installation)}</span> : null}
                              {group.amounts?.remoteArea !== undefined ? <span className="text-xs text-slate-500">(배송비 중 도서산간비 {formatWon(group.amounts.remoteArea)})</span> : null}
                            </>
                          )}
                        </span>
                      ) : null}
                    </div>
                    <p className="text-slate-700">{header.postcode ? `(${header.postcode}) ` : ""}{header.address || "주소 미확인"}</p>
                  </div>
                  <div className="divide-y divide-slate-200">
                    {card.entries.map(({ detail, row, view, differs, showDestination, siteOption, quantityMismatch, readyExtra }, index) => {
                      const ready = detail.status === "READY";
                      const quantity = quantityText(row?.quantity);
                      const problemReason = ready ? "" : reviewReason(detail.reason, true);
                      return (
                        <div key={`${detail.lineNo}-${index}`} className="min-w-0 px-3 py-2 text-sm [overflow-wrap:anywhere]">
                          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,9rem)_3.5rem_minmax(0,8.5rem)_5.5rem]">
                            <strong className="col-start-1 row-start-1 min-w-0">{row?.productName || "발주서 행 정보 없음"}</strong>
                            <div className="col-start-1 row-start-2 flex min-w-0 flex-wrap items-baseline gap-x-2 text-slate-600 sm:contents">
                              {row?.option ? <span className="min-w-0 sm:col-start-2 sm:row-start-1">{row.option}</span> : null}
                              <span className="sm:col-start-3 sm:row-start-1 sm:text-right">{quantity}</span>
                              {row?.orderId ? <span className="min-w-0 text-xs text-slate-400 sm:col-start-4 sm:row-start-1">{row.orderId}</span> : null}
                            </div>
                            <span className="col-start-2 row-start-1 text-right sm:col-start-5">
                              {ready ? (
                                <span className="whitespace-nowrap text-xs font-medium text-emerald-700">✓ {detail.submissionState === "SUBMITTED" ? "주문 접수" : "확인 완료"}</span>
                              ) : (
                                <Badge className={statusClass(detail.status)}>{statusLabel(detail.status)}</Badge>
                              )}
                            </span>
                          </div>
                          {differs.name || differs.phone ? (
                            <p className="mt-1 font-medium text-amber-800">받는 분 다름: {[differs.name ? view.name || "수취인 미확인" : "", differs.phone ? view.phone || "연락처 없음" : ""].filter(Boolean).join(" · ")}</p>
                          ) : null}
                          {differs.address ? (
                            <p className="mt-1 font-medium text-amber-800">배송지 다름: {view.postcode ? `(${view.postcode}) ` : ""}{view.address || "주소 미확인"}</p>
                          ) : null}
                          {showDestination ? <p className="mt-1 text-xs text-slate-500">납품처 {row?.destination}</p> : null}
                          {row?.memo ? <p className="mt-1 text-xs text-slate-600">메모 {row.memo}</p> : null}
                          {siteOption ? <p className="mt-1 text-xs font-medium text-amber-800">{job.sourceSystem} 옵션: {siteOption}</p> : null}
                          {quantityMismatch ? (
                            <p className="mt-1 font-semibold text-rose-700">수량 다름: 발주서 {quantityMismatch.sheet} · {job.sourceSystem} {quantityMismatch.site}</p>
                          ) : null}
                          {problemReason ? <p className="mt-1 text-red-800">{problemReason}</p> : null}
                          {readyExtra ? <p className="mt-1 text-slate-700">{readyExtra}</p> : null}
                          {detail.submissionState === "UNKNOWN" ? <p className="mt-1 font-semibold text-rose-700">UNKNOWN · 결과 불명확: 주문내역 확인 전 재시도 금지</p> : null}
                          {detail.reviewNotes?.length ? <p className="mt-1 font-medium text-amber-800">특이사항: {detail.reviewNotes.join(" / ")}</p> : null}
                          {detail.orderNumber ? <p className="mt-1 font-semibold text-emerald-700">주문번호 {detail.orderNumber}</p> : null}
                          {detail.submittedAt ? <p className="mt-1 text-xs text-slate-600">제출 {formatDateTime(detail.submittedAt)}</p> : null}
                        </div>
                      );
                    })}
                  </div>
                  <details className="border-t border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                    <summary className="cursor-pointer select-none font-medium text-slate-700">상세 보기</summary>
                    <div className="mt-2 space-y-3">
                      {card.entries.map(({ detail, row }, index) => (
                        <dl key={`info-${detail.lineNo}-${index}`} className="grid min-w-0 grid-cols-[5.5rem_minmax(0,1fr)] gap-x-2 gap-y-0.5 [overflow-wrap:anywhere]">
                          <dt className="col-span-2 font-semibold text-slate-700">{detail.lineNo}행 · {row?.productName || "발주서 행 정보 없음"}</dt>
                          <dt>상품 ID</dt><dd>{detail.productId || "미확정"}</dd>
                          <dt>확정 옵션</dt><dd>{detail.optionName || "미확정"}</dd>
                          <dt>확정 수량</dt><dd>{detail.quantity ?? "-"}</dd>
                          {detail.addressMode ? <><dt>배송지 입력</dt><dd>{detail.addressMode === "shippingNew" ? "직접 입력" : "신규 배송지"}</dd></> : null}
                          <dt>우편번호</dt><dd>{detail.postcodeDecision || "우편번호 판정 미확인"}</dd>
                          {typeof detail.unitPrice === "number" && Number.isFinite(detail.unitPrice) && typeof detail.quantity === "number" && Number.isFinite(detail.quantity)
                            ? <><dt>상품 금액</dt><dd>{formatWon(detail.unitPrice)} × {detail.quantity} = {formatWon(detail.unitPrice * detail.quantity)}</dd></>
                            : null}
                          {row?.destination ? <><dt>납품처 원문</dt><dd>{row.destination}</dd></> : null}
                          {detail.reason ? <><dt>원문 사유</dt><dd>{detail.reason}</dd></> : null}
                        </dl>
                      ))}
                    </div>
                  </details>
                </section>
              );
            })}
          </div>
        ) : (
          <p className="mt-4 text-sm text-slate-600">행별 예외가 없습니다. 주문 행 탭에서 상품과 배송 정보를 검토하세요.</p>
        )}
        {alreadyReviewed && review ? (
          <p className="mt-3 text-xs text-slate-600">{review.reviewedByName || "주문 운영자"} · {formatDateTime(review.updatedAt)} {review.note ? `· ${review.note}` : ""}</p>
        ) : null}
      </div>
      {submissionEligible ? (
        <div className="flex flex-col gap-3 rounded-lg border border-rose-200 bg-rose-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="font-semibold text-rose-950">2단계 · 주문하기</h3>
            <p className="mt-1 text-sm leading-6 text-rose-900/80">
              누르면 회사 PC가 상품과 배송정보를 다시 검증한 뒤 {job.sourceSystem}에 실제 주문을 제출합니다.
            </p>
          </div>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button className="bg-rose-700 text-white hover:bg-rose-800" disabled={loading}>
                <ShieldCheck className="h-4 w-4" />
                주문하기
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{job.sourceSystem} 주문 {report.totalRows}건을 실제로 확정할까요?</AlertDialogTitle>
                <AlertDialogDescription className="leading-6">
                  확인을 누르면 회사 PC가 제출 잠금과 일회성 승인을 검증한 뒤 최종 주문 요청을 실행합니다. 주문번호가 생성된 뒤에는 이 페이지에서 자동 취소되지 않습니다.
                </AlertDialogDescription>
                <div className="mt-3 w-full">
                  <label className="text-sm font-medium text-slate-900" htmlFor="final-approval-code">최종 승인 코드</label>
                  <Input
                    id="final-approval-code"
                    type="password"
                    autoComplete="off"
                    className="mt-2"
                    value={approvalCode}
                    onChange={(event) => setApprovalCode(event.target.value)}
                    placeholder="승인 코드를 입력하세요"
                  />
                </div>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>취소</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-rose-700 text-white hover:bg-rose-800"
                  disabled={!approvalCode.trim()}
                  onClick={() => {
                    onFinalSubmit(approvalCode.trim());
                    setApprovalCode("");
                  }}
                >
                  주문하기
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      ) : submissionInProgress ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900">
          실제 주문 확정 요청이 등록되었습니다. 중복 주문을 막기 위해 처리 중에는 다시 요청할 수 없습니다.
        </div>
      ) : submissionCompleted ? (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm leading-6 text-emerald-900">
          실제 주문 제출이 완료되었습니다. 위 처리 상세에서 주문번호와 행별 결과를 확인하세요.
        </div>
      ) : (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-slate-700">
          {blockedReason}
        </div>
      )}
    </div>
  );
}

function WorkerSummary({
  label,
  name,
  email,
  date,
}: {
  label: string;
  name?: string;
  email?: string;
  date?: string;
}) {
  return (
    <div className="rounded-md border border-[#d5dae1] bg-white p-3">
      <span className="text-xs font-semibold text-slate-600">{label}</span>
      <p className="mt-1 font-medium">{name || "알 수 없음"}</p>
      {email ? <p className="text-xs text-slate-600">{email}</p> : null}
      {date ? <p className="mt-2 text-xs text-slate-600">{formatDateTime(date)}</p> : null}
    </div>
  );
}

function AuditLogItem({ log }: { log: AuditLog }) {
  return (
    <div className="flex flex-col gap-2 p-4 sm:flex-row sm:items-start sm:justify-between">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge className="border-[#d5dae1] bg-slate-50 text-slate-700">{auditActionLabel(log.action)}</Badge>
          <span className="text-sm font-medium">{log.actorName || "알 수 없음"}</span>
          {log.actorEmail ? <span className="text-xs text-slate-600">{log.actorEmail}</span> : null}
        </div>
        <p className="mt-2 text-sm leading-6 text-slate-700">{log.detail}</p>
      </div>
      <time className="text-sm font-medium tabular-nums text-slate-600">{formatDateTime(log.createdAt)}</time>
    </div>
  );
}

function auditActionLabel(action: string) {
  if (action === "ORDER_CREATED") return "주문 접수";
  if (action === "STATUS_CHANGED") return "상태 변경";
  if (action === "BACKGROUND_RUN_FINISHED") return "주문 준비 완료";
  if (action === "FINAL_SUBMISSION_APPROVED") return "최종 주문 승인";
  if (action === "FINAL_SUBMISSION_FINISHED") return "최종 주문 결과";
  return action;
}

function formatDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function OperationsCalendar({
  jobs,
  monthDate,
  selectedDateKey,
  onMonthChange,
  onSelectedDateChange,
  onOpenJob,
}: {
  jobs: Job[];
  monthDate: Date;
  selectedDateKey: string;
  onMonthChange: (date: Date) => void;
  onSelectedDateChange: (dateKey: string) => void;
  onOpenJob: (id: string) => void;
}) {
  const days = useMemo(() => buildCalendarDays(monthDate, jobs), [jobs, monthDate]);
  const monthLabel = new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "long",
  }).format(monthDate);
  const monthJobs = jobs.filter((job) => {
    const date = new Date(job.createdAt);
    return date.getFullYear() === monthDate.getFullYear() && date.getMonth() === monthDate.getMonth();
  });
  const queued = monthJobs.filter((job) => job.status === "QUEUED").length;
  const failed = monthJobs.filter((job) => job.status === "FAILED").length;
  const selectedJobs = jobs.filter((job) => toDateKey(job.createdAt) === selectedDateKey);
  const recentJobs = [...jobs]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 12);

  function moveMonth(amount: number) {
    onMonthChange(new Date(monthDate.getFullYear(), monthDate.getMonth() + amount, 1));
  }

  return (
    <section className="rounded-lg border border-[#d5dae1] bg-white">
      <div className="flex flex-col gap-3 border-b border-[#d5dae1] p-4 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-md bg-teal-50 text-teal-700">
            <CalendarDays className="h-5 w-5" />
          </span>
          <div>
            <h2 className="text-lg font-semibold">전체 일정과 기록</h2>
            <p className="text-sm text-slate-600">업로드, 검증 결과, 실행 대기 상태를 월 단위로 봅니다.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge className="border-[#d5dae1] bg-slate-50 text-slate-700">{jobs.length}개 작업</Badge>
          <Badge className="border-amber-200 bg-amber-50 text-amber-700">{queued}개 실행 대기</Badge>
          <Badge className="border-rose-200 bg-rose-50 text-rose-700">{failed}개 실패 포함</Badge>
        </div>
      </div>

      <div className="grid gap-4 p-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="rounded-lg border border-[#d5dae1]">
        <div className="flex flex-col gap-3 border-b border-[#d5dae1] p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <div>
              <h3 className="font-semibold">{monthLabel}</h3>
              <p className="text-sm text-slate-600">날짜를 선택하면 우측에 기록이 펼쳐집니다.</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="icon" aria-label="이전 달" onClick={() => moveMonth(-1)}>
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button variant="outline" onClick={() => onMonthChange(new Date())}>오늘</Button>
            <Button variant="outline" size="icon" aria-label="다음 달" onClick={() => moveMonth(1)}>
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-7 border-b border-[#d5dae1] bg-slate-50 text-center text-xs font-medium text-slate-600">
          {["일", "월", "화", "수", "목", "금", "토"].map((day) => (
            <div key={day} className="px-2 py-2">{day}</div>
          ))}
        </div>
        <div className="grid grid-cols-7">
          {days.map((day) => (
            <button
              key={day.key}
              className={`min-h-[128px] border-b border-r border-[#d5dae1] p-2 text-left last:border-r-0 ${
                day.inMonth ? "bg-white" : "bg-slate-50 text-slate-600"
              } ${selectedDateKey === day.key ? "ring-2 ring-inset ring-[#0f766e]" : ""}`}
              onClick={() => onSelectedDateChange(day.key)}
            >
              <div className="mb-2 flex items-center justify-between">
                <span
                  className={`flex h-7 w-7 items-center justify-center rounded-full text-sm ${
                    day.isToday ? "bg-[#0f766e] font-semibold text-white" : ""
                  }`}
                >
                  {day.label}
                </span>
                {day.jobs.length ? <span className="text-xs text-slate-600">{day.jobs.length}건</span> : null}
              </div>
              <div className="space-y-1">
                {day.jobs.slice(0, 3).map((job) => (
                  <span
                    key={job.id}
                    className={`block w-full rounded border px-2 py-1 text-xs leading-5 ${statusClass(job.status)}`}
                  >
                    <span className="block truncate font-medium">{job.filename}</span>
                    <span>{job.totalRows}건 · {statusLabel(job.status)}</span>
                  </span>
                ))}
                {day.jobs.length > 3 ? (
                  <div className="rounded bg-slate-100 px-2 py-1 text-xs text-slate-600">
                    +{day.jobs.length - 3}건 더 있음
                  </div>
                ) : null}
              </div>
            </button>
          ))}
        </div>
        </div>

        <aside className="space-y-4">
          <div className="rounded-lg border border-[#d5dae1] bg-slate-50 p-4">
            <h3 className="font-semibold">월간 현황</h3>
            <div className="mt-4 grid gap-3">
              <CalendarStat label="저장 작업" value={monthJobs.length} />
              <CalendarStat label="실행 대기" value={queued} />
              <CalendarStat label="실패 포함" value={failed} />
            </div>
          </div>

          <div className="rounded-lg border border-[#d5dae1] bg-white p-4">
            <h3 className="font-semibold">{selectedDateKey || "선택 날짜"} 기록</h3>
            <div className="mt-3 space-y-2">
              {selectedJobs.length ? (
                selectedJobs.map((job) => (
                  <CalendarRecord key={job.id} job={job} onOpenJob={onOpenJob} />
                ))
              ) : (
                <p className="rounded-md border border-dashed border-slate-300 p-3 text-sm text-slate-600">
                  이 날짜에 저장된 주문 작업이 없습니다.
                </p>
              )}
            </div>
          </div>

          <div className="rounded-lg border border-[#d5dae1] bg-white p-4">
            <h3 className="font-semibold">최근 기록</h3>
            <div className="mt-3 max-h-[360px] space-y-2 overflow-auto">
              {recentJobs.length ? (
                recentJobs.map((job) => (
                  <CalendarRecord key={job.id} job={job} onOpenJob={onOpenJob} compact />
                ))
              ) : (
                <p className="text-sm text-slate-600">아직 기록이 없습니다.</p>
              )}
            </div>
          </div>
        </aside>
      </div>
    </section>
  );
}

function CalendarRecord({
  job,
  onOpenJob,
  compact = false,
}: {
  job: Job;
  onOpenJob: (id: string) => void;
  compact?: boolean;
}) {
  const time = new Intl.DateTimeFormat("ko-KR", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(job.createdAt));

  return (
    <button
      className="w-full rounded-md border border-[#d5dae1] bg-slate-50 p-3 text-left hover:border-[#0f766e] hover:bg-teal-50"
      onClick={() => onOpenJob(job.id)}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">{job.filename}</span>
          <span className="mt-1 block text-xs text-slate-600">
            {time} · {job.sourceSystem || "미지정"} · {job.totalRows}건 · {workerLabel(job)}
            {!compact ? ` · 완료 ${job.readyRows} · 실패 ${job.failedRows}` : ""}
          </span>
        </span>
        <Badge className={statusClass(job.status)}>{statusLabel(job.status)}</Badge>
      </div>
    </button>
  );
}

function CalendarStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center justify-between rounded-md border border-[#d5dae1] bg-white px-3 py-2">
      <span className="text-sm text-slate-600">{label}</span>
      <strong className="text-lg">{value.toLocaleString()}</strong>
    </div>
  );
}

function ChannelsPage() {
  return (
    <section className="rounded-lg border border-[#d5dae1] bg-white">
      <SectionHeader
        icon={<Building2 className="h-5 w-5" />}
        title="채널/ERP 관리"
        text="주문을 받을 사이트와 ERP를 등록하고, 채널별 실행 정책을 관리합니다."
      />
      <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="overflow-hidden rounded-md border border-[#d5dae1]">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>채널</TableHead>
                <TableHead>유형</TableHead>
                <TableHead>상태</TableHead>
                <TableHead>처리 규칙</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {channelPlans.map((channel) => (
                <TableRow key={channel.name}>
                  <TableCell className="font-medium">{channel.name}</TableCell>
                  <TableCell>{channel.type}</TableCell>
                  <TableCell><Badge className="border-[#d5dae1] bg-slate-50 text-slate-700">{channel.status}</Badge></TableCell>
                  <TableCell className="whitespace-normal">{channel.rule}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <SideNote
          title="채널별로 필요한 설정"
          items={["로그인 방식", "상품 검색 기준", "장바구니/전표 입력 위치", "승인 후 제출 방식", "주문번호 수집 위치"]}
        />
      </div>
    </section>
  );
}

function MappingPage() {
  return (
    <section className="rounded-lg border border-[#d5dae1] bg-white">
      <SectionHeader
        icon={<MapIcon className="h-5 w-5" />}
        title="상품·거래처 매핑"
        text="사이트마다 다른 상품명, ERP 품목코드, 거래처명을 내부 기준으로 맞춥니다."
      />
      <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="overflow-hidden rounded-md border border-[#d5dae1]">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>원본명</TableHead>
                <TableHead>표준 상품</TableHead>
                <TableHead>코드</TableHead>
                <TableHead>상태</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {mappingExamples.map((item) => (
                <TableRow key={item.source}>
                  <TableCell className="font-medium">{item.source}</TableCell>
                  <TableCell>{item.canonical}</TableCell>
                  <TableCell>{item.code}</TableCell>
                  <TableCell>
                    <Badge className={item.status === "확정" ? statusClass("READY") : statusClass("HOLD")}>
                      {item.status}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <SideNote
          title="매핑 큐"
          items={["상품명 후보 자동 추천", "ERP 품목코드 연결", "거래처 별칭 등록", "가격 차이 허용 범위", "수동 확정 이력"]}
        />
      </div>
    </section>
  );
}

function ExceptionsPage({ jobs, onOpenJob }: { jobs: Job[]; onOpenJob: (id: string) => void }) {
  const exceptions = jobs.filter((job) => job.status === "FAILED" || job.status === "HOLD" || job.failedRows > 0 || job.holdRows > 0 ||
    (job.report?.failedRows ?? 0) > 0 || (job.report?.holdRows ?? 0) > 0 || job.report?.details.some(detail => detail.submissionState === "UNKNOWN"));

  return (
    <section className="rounded-lg border border-[#d5dae1] bg-white">
      <SectionHeader
        icon={<FileWarning className="h-5 w-5" />}
        title="예외 처리"
        text="상품 매칭 불가, 가격 차이, 주소 오류, 로그인 만료 같은 문제를 모아 봅니다."
      />
      <div className="p-4">
        {exceptions.length ? (
          <div className="grid gap-2">
            {exceptions.map((job) => (
              <button
                key={job.id}
                className="rounded-md border border-[#d5dae1] bg-slate-50 p-3 text-left hover:border-[#0f766e] hover:bg-teal-50"
                onClick={() => onOpenJob(job.id)}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{job.filename}</span>
                  <Badge className={statusClass(job.status)}>{statusLabel(job.status)}</Badge>
                </div>
                <div className="mt-1 text-sm text-slate-600">
                  {job.sourceSystem || "미지정"} · 보류 {job.report?.holdRows ?? job.holdRows}건 · 실패 {job.report?.failedRows ?? job.failedRows}건
                  {job.report?.details.some(detail => detail.submissionState === "UNKNOWN") ? " · UNKNOWN: 주문내역 확인 필요" : ""}
                </div>
              </button>
            ))}
          </div>
        ) : (
          <EmptyPanel title="예외 없음" text="현재 보류나 실패가 포함된 작업이 없습니다." />
        )}
      </div>
    </section>
  );
}

function RunsPage() {
  return (
    <section className="rounded-lg border border-[#d5dae1] bg-white">
      <SectionHeader
        icon={<History className="h-5 w-5" />}
        title="실행 기록"
        text="자동화 실행 단계별 로그, 작업자, 승인 대기 지점을 추적합니다."
      />
      <div className="p-4">
        <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
          {runSteps.map((step, index) => (
            <div key={step} className="rounded-lg border border-[#d5dae1] bg-slate-50 p-4">
              <span className="text-xs text-slate-600">STEP {index + 1}</span>
              <h3 className="mt-1 font-semibold">{step}</h3>
              <p className="mt-2 text-sm text-slate-600">
                {index < 4 ? "작업자와 자동 검증 기록" : index === 5 ? "사용자 승인 필요" : "결과와 담당자 기록"}
              </p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function ReportsPage({ jobs }: { jobs: Job[] }) {
  const totalRows = jobs.reduce((sum, job) => sum + job.totalRows, 0);
  const failedRows = jobs.reduce((sum, job) => sum + job.failedRows, 0);
  const readyRows = jobs.reduce((sum, job) => sum + job.readyRows, 0);

  return (
    <section className="rounded-lg border border-[#d5dae1] bg-white">
      <SectionHeader
        icon={<Database className="h-5 w-5" />}
        title="리포트"
        text="채널별 처리량, 실패율, 실행 대기 현황을 볼 수 있게 구성합니다."
      />
      <div className="grid gap-3 p-4 md:grid-cols-3">
        <OverviewCard label="누적 주문 행" value={totalRows} />
        <OverviewCard label="검증 완료 행" value={readyRows} />
        <OverviewCard label="실패 행" value={failedRows} />
      </div>
      <div className="border-t border-[#d5dae1] p-4">
        <EmptyPanel title="다운로드 리포트 영역" text="작업 상세의 리포트 다운로드와 별도로, 기간·채널·실패 사유별 리포트를 이곳에 추가합니다." />
      </div>
    </section>
  );
}

function MembershipPage() {
  return (
    <section className="rounded-lg border border-[#d5dae1] bg-white">
      <SectionHeader
        icon={<UserRound className="h-5 w-5" />}
        title="회원가입과 로그인"
        text="GPT 로그인 보호와 별도로, 운영 사이트 자체 회원 체계를 준비합니다."
      />
      <div className="grid gap-4 p-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-4">
          <div className="grid gap-3 md:grid-cols-3">
            <PolicyCard title="가입 방식" text="초대 링크 또는 관리자 등록으로 시작하고, 신규 가입은 승인 대기 상태로 둡니다." />
            <PolicyCard title="로그인 보안" text="이메일 인증, 비밀번호 재설정, 세션 만료, 실패 횟수 제한을 기본 정책으로 둡니다." />
            <PolicyCard title="작업 감사" text="업로드, 상태 변경, 승인, 주문 제출, 권한 변경은 사용자와 시간 기준으로 기록합니다." />
          </div>

          <div className="overflow-hidden rounded-md border border-[#d5dae1]">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>역할</TableHead>
                  <TableHead>허용 범위</TableHead>
                  <TableHead>예상 인원</TableHead>
                  <TableHead>제한</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {membershipRoles.map((item) => (
                  <TableRow key={item.role}>
                    <TableCell className="font-medium">{item.role}</TableCell>
                    <TableCell className="whitespace-normal">{item.scope}</TableCell>
                    <TableCell>{item.users}</TableCell>
                    <TableCell className="whitespace-normal text-slate-700">{item.risk}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="rounded-lg border border-[#d5dae1] bg-slate-50 p-4">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-teal-700" />
              <h3 className="font-semibold">주문 실행 권한 기준</h3>
            </div>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <PolicyCard title="일반 작업" text="파일 업로드, 검증 결과 확인, 보류 사유 수정은 주문 운영자 이상에게 허용합니다." />
              <PolicyCard title="외부 변경 작업" text="B2B몰 주문 확정, 결제, ERP 전표 등록은 승인 담당자 이상만 처리합니다." />
            </div>
          </div>
        </div>

        <aside className="space-y-4">
          <div className="rounded-lg border border-[#d5dae1] bg-[#fff8e6] p-4">
            <div className="flex items-center gap-2">
              <KeyRound className="h-5 w-5 text-amber-700" />
              <h3 className="font-semibold">현재 상태</h3>
            </div>
            <p className="mt-3 text-sm leading-6 text-slate-700">
              지금 배포된 사이트는 GPT 계정 기반의 비공개 접근으로 보호됩니다. 별도 회원가입은 아직 실제 로그인 서버와 연결되지 않은 설계 단계입니다.
            </p>
          </div>
          <div className="rounded-lg border border-[#d5dae1] bg-white p-4">
            <h3 className="font-semibold">구현 순서</h3>
            <div className="mt-3 space-y-2">
              {authRoadmap.map((item) => (
                <div key={item.title} className="rounded-md border border-[#d5dae1] bg-slate-50 p-3">
                  <span className="text-xs font-semibold text-teal-700">{item.title}</span>
                  <p className="mt-1 text-sm leading-6 text-slate-600">{item.text}</p>
                </div>
              ))}
            </div>
          </div>
          <SideNote
            title="추가로 정할 것"
            items={["외부 직원 가입 허용 여부", "관리자 승인 담당자", "비밀번호 정책", "휴면 계정 기준", "퇴사자 계정 잠금 방식"]}
          />
        </aside>
      </div>
    </section>
  );
}

function SettingsPage() {
  return (
    <section className="rounded-lg border border-[#d5dae1] bg-white">
      <SectionHeader
        icon={<Settings className="h-5 w-5" />}
        title="관리자 설정"
        text="운영자가 회원, 권한, 채널, 상품 매핑, 승인 정책을 관리하는 영역입니다."
      />
      <div className="space-y-4 p-4">
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {adminCards.map((card) => (
            <PolicyCard key={card.title} title={card.title} text={card.text} />
          ))}
        </div>

        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
          <div className="space-y-4">
            <div className="overflow-hidden rounded-lg border border-[#d5dae1]">
              <div className="border-b border-[#d5dae1] bg-slate-50 p-4">
                <h3 className="font-semibold">회원 승인 대기</h3>
                <p className="mt-1 text-sm text-slate-600">가입 요청자는 관리자가 역할을 지정해야 주문 화면에 접근합니다.</p>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>이름</TableHead>
                    <TableHead>이메일</TableHead>
                    <TableHead>요청 역할</TableHead>
                    <TableHead>상태</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pendingMembers.map((member) => (
                    <TableRow key={member.email}>
                      <TableCell className="font-medium">{member.name}</TableCell>
                      <TableCell>{member.email}</TableCell>
                      <TableCell>{member.request}</TableCell>
                      <TableCell>
                        <Badge className={member.status === "승인 대기" ? statusClass("HOLD") : statusClass("FAILED")}>
                          {member.status}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="overflow-hidden rounded-lg border border-[#d5dae1]">
              <div className="border-b border-[#d5dae1] bg-slate-50 p-4">
                <h3 className="font-semibold">승인 정책</h3>
                <p className="mt-1 text-sm text-slate-600">외부 사이트나 ERP에 실제 변경이 생기는 작업은 승인 단계를 둡니다.</p>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>작업</TableHead>
                    <TableHead>담당 권한</TableHead>
                    <TableHead>승인</TableHead>
                    <TableHead>기록</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {approvalPolicies.map((policy) => (
                    <TableRow key={policy.step}>
                      <TableCell className="font-medium">{policy.step}</TableCell>
                      <TableCell>{policy.owner}</TableCell>
                      <TableCell>
                        <Badge className={policy.approval === "불필요" ? statusClass("READY") : statusClass("HOLD")}>
                          {policy.approval}
                        </Badge>
                      </TableCell>
                      <TableCell className="whitespace-normal">{policy.log}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>

          <aside className="space-y-4">
            <SideNote
              title="관리자만 바꾸는 값"
              items={["회원 승인과 차단", "역할별 권한", "채널 로그인 정책", "상품·거래처 매핑 기준", "가격 차이 허용 범위", "주문 제출 승인 단계"]}
            />
            <div className="rounded-lg border border-[#d5dae1] bg-[#fff8e6] p-4">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-5 w-5 text-amber-700" />
                <h3 className="font-semibold">운영 원칙</h3>
              </div>
              <p className="mt-3 text-sm leading-6 text-slate-700">
                관리자가 설정을 바꾸면 설정 변경자와 시간이 기록되어야 합니다. 주문 작업 로그와 같은 기준으로 남겨야 나중에 문제가 생겨도 추적할 수 있습니다.
              </p>
            </div>
            <div className="rounded-lg border border-[#d5dae1] bg-white p-4">
              <h3 className="font-semibold">다음 구현</h3>
              <div className="mt-3 space-y-2 text-sm text-slate-600">
                <p className="rounded-md border border-[#d5dae1] bg-slate-50 p-3">회원 승인 버튼과 역할 변경 저장</p>
                <p className="rounded-md border border-[#d5dae1] bg-slate-50 p-3">채널별 로그인 정보 보관 방식 결정</p>
                <p className="rounded-md border border-[#d5dae1] bg-slate-50 p-3">상품 매핑 DB와 변경 이력 연결</p>
              </div>
            </div>
          </aside>
        </div>
      </div>
    </section>
  );
}

function SectionHeader({ icon, title, text }: { icon: React.ReactNode; title: string; text: string }) {
  return (
    <div className="flex items-center gap-3 border-b border-[#d5dae1] p-4">
      <span className="flex h-10 w-10 items-center justify-center rounded-md bg-teal-50 text-teal-700">{icon}</span>
      <div>
        <h2 className="text-lg font-semibold">{title}</h2>
        <p className="text-sm text-slate-600">{text}</p>
      </div>
    </div>
  );
}

function SideNote({ title, items }: { title: string; items: string[] }) {
  return (
    <aside className="rounded-lg border border-[#d5dae1] bg-slate-50 p-4">
      <h3 className="font-semibold">{title}</h3>
      <ul className="mt-3 space-y-2 text-sm text-slate-600">
        {items.map((item) => (
          <li key={item} className="flex gap-2">
            <CheckCircle2 className="mt-0.5 h-4 w-4 text-teal-700" />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </aside>
  );
}

function EmptyPanel({ title, text }: { title: string; text: string }) {
  return (
    <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-6 text-center">
      <h3 className="font-semibold">{title}</h3>
      <p className="mt-2 text-sm text-slate-600">{text}</p>
    </div>
  );
}

function OrderTable({ rows }: { rows: OrderRow[] }) {
  return (
    <div className="order-rows-table rounded-md border border-[#d5dae1]">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-16">행</TableHead>
            <TableHead>상태</TableHead>
            <TableHead>출처</TableHead>
            <TableHead>주문번호</TableHead>
            <TableHead>상품</TableHead>
            <TableHead>수량</TableHead>
            <TableHead>수취인</TableHead>
            <TableHead>배송지</TableHead>
            <TableHead>배송 메모</TableHead>
            <TableHead>사유</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={`${row.lineNo}-${row.orderId}-${row.productName}`}>
              <TableCell>{row.lineNo}</TableCell>
              <TableCell>
                <Badge className={statusClass(row.status)}>{statusLabel(row.status)}</Badge>
              </TableCell>
              <TableCell>{row.sourceSystem || "미지정"}</TableCell>
              <TableCell>{row.orderId || "-"}</TableCell>
              <TableCell className="max-w-[220px] whitespace-normal font-medium">
                {row.productName || "-"}
                {row.option ? <div className="text-xs font-normal text-slate-700">옵션: {row.option}</div> : null}
                <div className="text-xs font-normal text-slate-600">{row.category}</div>
              </TableCell>
              <TableCell>{row.quantity || "-"}</TableCell>
              <TableCell>
                {row.centerOrder ? `센터 발주(수취인: ${row.recipientName || "미확정"})` : row.recipientName || "-"}
                {row.centerOrder ? <div className="text-xs text-slate-600">{row.centerOrderEvidence?.join(" · ")}</div> : null}
                <div className="text-xs text-slate-600">{row.recipientPhone}</div>
              </TableCell>
              <TableCell className="max-w-[260px] whitespace-normal">
                {row.address} {row.addressDetail}
              </TableCell>
              <TableCell className="max-w-[200px] whitespace-normal">{row.memo || "-"}</TableCell>
              <TableCell className="max-w-[260px] whitespace-normal text-slate-700">
                {row.reason || "주문 전 검증 통과"}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function OrderRowCard({ row }: { row: OrderRow }) {
  return (
    <article className="rounded-xl border border-[#d5dae1] bg-white p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs text-slate-600">{row.sourceSystem} · 원본 {row.lineNo}행</p>
          <h3 className="mt-2 font-semibold">{row.productName}</h3>
          {row.option ? <p className="mt-1 text-sm text-slate-600">{row.option}</p> : null}
        </div>
        <Badge className={statusClass(row.status)}>{statusLabel(row.status)}</Badge>
      </div>
      <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-2 border-t border-slate-100 pt-3 text-sm">
        <dt className="text-slate-600">원주문번호</dt>
        <dd className="break-all">{row.orderId || "-"}</dd>
        <dt className="text-slate-600">수량</dt>
        <dd>{row.quantity}개</dd>
        <dt className="text-slate-600">수취인</dt>
        <dd>
          {row.centerOrder ? `센터 발주(수취인: ${row.recipientName || "미확정"})` : row.recipientName || "-"}
          {row.centerOrder ? <span className="mt-1 block text-xs text-slate-600">{row.centerOrderEvidence?.join(" · ")}</span> : null}
          <span className="mt-1 block text-xs text-slate-600">{row.recipientPhone}</span>
        </dd>
        <dt className="text-slate-600">배송지</dt>
        <dd className="break-words leading-6">{row.address} {row.addressDetail}</dd>
        <dt className="text-slate-600">배송 메모</dt>
        <dd className="break-words">{row.memo || "-"}</dd>
        {row.reason ? <><dt className="text-slate-600">검증 사유</dt><dd className="leading-6">{row.reason}</dd></> : null}
      </dl>
    </article>
  );
}

// 주문 행을 정상·보류·실패로 나누고, 보류는 사유별로 묶어 보여 준다. 보기 전환은 화면 표시만 바꾼다.
function OrderRowsPanel({ rows }: { rows: OrderRow[] }) {
  const [view, setView] = useState<RowView>("all");
  if (!rows.length) return <EmptyState />;
  const counts = rowCounts(rows);
  const sections = rowSections(rows, view);
  const filters: { value: RowView; label: string; count: number }[] = [
    { value: "all", label: "전체", count: counts.all },
    { value: "hold", label: "보류", count: counts.hold },
    { value: "failed", label: "실패", count: counts.failed },
    { value: "ready", label: "정상", count: counts.ready },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="주문 행 보기">
        {filters.map((filter) => (
          <Button
            key={filter.value}
            size="sm"
            variant={view === filter.value ? "default" : "outline"}
            aria-pressed={view === filter.value}
            disabled={filter.value !== "all" && filter.count === 0}
            onClick={() => setView(filter.value)}
          >
            {filter.label} {filter.count}건
          </Button>
        ))}
      </div>
      {counts.hold > 0 ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900">
          보류 {counts.hold}건 · 사유별로 묶어 맨 위에 표시합니다. 정상 행과 섞이지 않게 나눴습니다.
        </p>
      ) : null}
      <div role="region" aria-label="주문 행 표" tabIndex={0} className="order-rows-scroll space-y-3 md:max-h-[55vh] md:overflow-auto">
      {sections.length === 0 ? <p className="text-sm text-slate-600">이 보기에 해당하는 행이 없습니다.</p> : null}
      {sections.map((section) => (
        <section
          key={section.key}
          aria-label={`${section.title} ${section.rows.length}건`}
          className={section.key === "hold" ? "space-y-4 rounded-xl border border-amber-200 bg-amber-50/40 p-3" : "space-y-4"}
        >
          <h3 className="flex items-center gap-2 font-semibold">
            <Badge className={statusClass(section.key === "hold" ? "HOLD" : section.key === "failed" ? "FAILED" : "READY")}>{section.title}</Badge>
            {section.rows.length}건
          </h3>
          {section.groups.length
            ? section.groups.map((group) => (
                <div key={group.label} className="space-y-3">
                  <p className="text-sm font-semibold text-amber-900">사유: {group.label} · {group.rows.length}건</p>
                  <ResponsiveOrderRows rows={group.rows} />
                </div>
              ))
            : <ResponsiveOrderRows rows={section.rows} />}
        </section>
      ))}
      </div>
    </div>
  );
}

// 이카운트 업체 주문서 미리보기. 만들어질 주문서 내용과 보류 사유만 보여 주며 이카운트에는 아무것도 보내지 않는다.
function EcountOrderPanel({ view, saved }: { view: ReturnType<typeof buildEcountOrderView>; saved: boolean }) {
  const ready = view.status === "READY";
  const quantityMatches = view.totals.sourceQuantity === view.totals.plannedQuantity && !view.totals.sourceQuantityUnknownRows;
  return (
    <section aria-label="이카운트 주문서 미리보기" className="space-y-4 border-b border-[#d5dae1] p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold">{view.vendor} 주문서 미리보기</h3>
        <Badge className={ready ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-red-200 bg-red-50 text-red-800"}>전체 {view.statusLabel}</Badge>
        <span className="text-xs text-slate-600">{saved ? "저장된 작업" : "저장 전"} · 발주서 전체가 주문서 {view.orders.length || 0}장</span>
      </div>
      <p role="note" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900">{ECOUNT_PENDING_NOTICE}</p>
      <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-3">
        <div className="rounded-lg border border-[#d5dae1] p-3"><dt className="text-xs text-slate-600">주문서 줄 수</dt><dd className="text-lg font-bold tabular-nums">{view.totals.lineCount}줄</dd></div>
        <div className="rounded-lg border border-[#d5dae1] p-3"><dt className="text-xs text-slate-600">원본 총수량(발주서 전체)</dt><dd className="text-lg font-bold tabular-nums">{view.totals.sourceQuantityUnknownRows ? "계산 불가" : `${view.totals.sourceQuantity}개`}</dd></div>
        <div className={`rounded-lg border p-3 ${quantityMatches ? "border-[#d5dae1]" : "border-red-300 bg-red-50"}`}><dt className="text-xs text-slate-600">주문서 총수량</dt><dd className="text-lg font-bold tabular-nums">{view.totals.plannedQuantity}개{quantityMatches ? " · 일치" : " · 다름"}</dd></div>
      </dl>
      {view.orderReasons.length ? (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
          <p className="font-semibold">주문서 전체 보류 사유</p>
          <ul className="mt-1 list-inside list-disc break-words">{view.orderReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
        </div>
      ) : null}
      {view.heldRows.length ? (
        <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="font-semibold">보류된 원본 행 {view.heldRows.length}개 · 한 행이라도 보류면 주문서 전체가 보류입니다</p>
          <ul className="mt-1 space-y-1 break-words">{view.heldRows.map((entry) => <li key={String(entry.rowNo)}><span className="font-semibold">원본 {entry.rowNo}행</span>: {entry.reasons.join(" / ")}</li>)}</ul>
        </div>
      ) : null}
      {view.reviewFlags?.length ? <ul className="list-inside list-disc text-xs text-slate-700">{view.reviewFlags.map((flag) => <li key={flag}>{flag}</li>)}</ul> : null}
      {view.orders.map((order) => (
        <article key={order.key} aria-label={order.title} className="space-y-2 rounded-xl border border-[#d5dae1] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-semibold">{order.title}</h4>
            <Badge className={order.status === "READY" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-red-200 bg-red-50 text-red-800"}>{order.status === "READY" ? "준비됨" : "보류"}</Badge>
            <span className="text-sm text-slate-700">줄 {order.lineCount}개 · 총수량 {order.totalQuantity}개</span>
          </div>
          <div role="region" aria-label={`${order.title} 줄 목록`} tabIndex={0} className="max-h-[50vh] overflow-auto">
            <div className="hidden md:block">
              <Table>
                <TableHeader><TableRow><TableHead className="w-24">줄 · 원본 행</TableHead><TableHead>수취인</TableHead><TableHead className="min-w-[8.5rem]">연락처</TableHead><TableHead>주소</TableHead><TableHead>상품</TableHead><TableHead className="w-20">수량</TableHead><TableHead>비고</TableHead></TableRow></TableHeader>
                <TableBody>
                  {order.lines.map((line) => (
                    <TableRow key={line.no}>
                      <TableCell className="whitespace-nowrap tabular-nums">줄 {line.no}<div className="text-xs text-slate-600">원본 {line.rowNo}행</div></TableCell>
                      <TableCell className="max-w-[240px] whitespace-normal break-words">{line.recipient || "-"}<EcountRecipientHow line={line} /></TableCell>
                      <TableCell className="whitespace-nowrap">{line.phone}</TableCell>
                      <TableCell className="max-w-[260px] whitespace-normal break-words">{line.address}</TableCell>
                      <TableCell className="max-w-[240px] whitespace-normal break-words"><EcountItem line={line} /></TableCell>
                      <TableCell className="whitespace-normal tabular-nums">{line.quantity}{line.truckRequest ? <div className="text-xs text-slate-600">용차·화물 요청: 수량 합침</div> : null}</TableCell>
                      <TableCell className="max-w-[200px] whitespace-normal break-words">{line.memo || "-"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="space-y-2 md:hidden">
              {order.lines.map((line) => (
                <article key={line.no} className="rounded-lg border border-[#d5dae1] p-3 text-sm">
                  <p className="text-xs text-slate-600">줄 {line.no} · 원본 {line.rowNo}행</p>
                  <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
                    <dt className="text-slate-600">수취인</dt><dd className="break-words">{line.recipient || "-"}<EcountRecipientHow line={line} /></dd>
                    <dt className="text-slate-600">연락처</dt><dd className="break-all">{line.phone}</dd>
                    <dt className="text-slate-600">주소</dt><dd className="break-words">{line.address}</dd>
                    <dt className="text-slate-600">상품</dt><dd className="break-words"><EcountItem line={line} /></dd>
                    <dt className="text-slate-600">수량</dt><dd>{line.quantity}개{line.truckRequest ? " (용차·화물 요청: 수량 합침)" : ""}</dd>
                    <dt className="text-slate-600">비고</dt><dd className="break-words">{line.memo || "-"}</dd>
                  </dl>
                </article>
              ))}
            </div>
          </div>
        </article>
      ))}
    </section>
  );
}

type EcountLine = ReturnType<typeof buildEcountOrderView>["orders"][number]["lines"][number];

function EcountRecipientHow({ line }: { line: EcountLine }) {
  return (
    <>
      {line.recipientHow ? <div className="text-xs text-slate-600">정한 방식: {line.recipientHow}</div> : null}
      {line.destinationText ? <div className="break-words text-xs text-slate-600">발주서 원문: {line.destinationText}</div> : null}
    </>
  );
}

function EcountItem({ line }: { line: EcountLine }) {
  return (
    <>
      <span className="font-medium">{line.productText || "-"}</span>
      <div className="text-xs text-slate-600">{line.itemCode ? `이카운트 품목코드 ${line.itemCode}${line.itemName ? ` · ${line.itemName}` : ""}` : "이카운트 품목 연결 안 됨"}</div>
    </>
  );
}

function ResponsiveOrderRows({ rows }: { rows: OrderRow[] }) {
  return <>
    <div className="hidden md:block"><OrderTable rows={rows} /></div>
    <div className="space-y-2 md:hidden">{rows.map((row, index) => <OrderRowCard key={`${row.lineNo}-${index}`} row={row} />)}</div>
  </>;
}

function EmptyState() {
  return (
    <div className="flex min-h-[360px] flex-col items-center justify-center rounded-lg border border-dashed border-slate-300 bg-slate-50 p-8 text-center">
      <FileSpreadsheet className="mb-3 h-10 w-10 text-slate-600" />
      <h3 className="font-semibold">주문 엑셀을 업로드하세요</h3>
      <p className="mt-2 max-w-xl text-sm text-slate-600">
        THKC 발주서(.xlsx)를 그대로 올릴 수 있습니다. 일반 주문 엑셀은 order_id, category,
        product_name, quantity, customer_name, recipient_name, recipient_phone, address 열을 포함해야 합니다.
      </p>
      <Button className="mt-4" variant="outline" onClick={() => void downloadSample()}>
        <Download className="h-4 w-4" />
        샘플 엑셀
      </Button>
    </div>
  );
}

function MetricCard({
  icon,
  label,
  value,
  tone = "neutral",
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
  tone?: "neutral" | "ready" | "hold" | "failed";
}) {
  const colors = {
    neutral: "bg-slate-100 text-slate-700",
    ready: "bg-emerald-50 text-emerald-700",
    hold: "bg-amber-50 text-amber-700",
    failed: "bg-rose-50 text-rose-700",
  };
  return (
    <div className="rounded-2xl border border-[#d5dae1]/70 bg-white p-4">
      <div className="flex items-center justify-between">
        <span className="text-sm text-slate-600">{label}</span>
        <span className={`flex h-10 w-10 items-center justify-center rounded-xl [&>svg]:h-5 [&>svg]:w-5 ${colors[tone]}`}>{icon}</span>
      </div>
      <div className="mt-3 text-3xl font-semibold tracking-tight">{value.toLocaleString()}</div>
    </div>
  );
}

function PolicyCard({ title, text }: { title: string; text: string }) {
  return (
    <div className="rounded-lg border border-[#d5dae1] bg-slate-50 p-4">
      <h3 className="font-semibold">{title}</h3>
      <p className="mt-2 text-sm leading-6 text-slate-600">{text}</p>
    </div>
  );
}
