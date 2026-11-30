import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import QRCode from 'qrcode';
import { registerSW } from 'virtual:pwa-register';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  auth,
  authPersistenceReady,
  BOOTSTRAPPED_ADMIN_EMAIL,
  db,
  handleFirestoreError,
  signInWithGoogle,
  signOutGoogle,
  testConnection,
} from './firebase';
import {
  buildRankingReceiptDoc,
  buildRankingUniverse,
  renderBarChartHtml,
  renderRankingTableRows,
  resolveRankingDateRange,
  sortRankingItems,
  type RankingItem,
} from './ranking';
import {
  buildWhatsappUrls,
  downloadReceiptHtmlForPdf,
  fmtGsRow,
  renderPrintableReceipt,
  triggerPrintReceipt,
  type ReceiptDocument,
} from './receipts';
import {
  OperationType,
  type AdminEmailDoc,
  type AdminTab,
  type AppState,
  type AttendanceMarkDoc,
  type AuthTab,
  type EmployeeDoc,
  type ExtraPunchPair,
  type GpsHistoryDoc,
  type GpsLiveDoc,
  type GpsMode,
  type LayoutMode,
  type ManualExpenseDoc,
  type MapLayerMode,
  type MobSubTab,
  type PayrollDayDetail,
  type PayrollLiquidationDoc,
  type PunchTimestamps,
  type RankingDateFilter,
  type RankingMode,
  type RememberedMobUser,
  type RrhhSubTab,
} from './types';
import {
  compressImageToDataUrl,
  computeDayHours,
  computeParaguayLegalLiquidation,
  currentMonthStr,
  currentYearStr,
  dateStrFromMs,
  DEFAULT_SECTORS,
  escapeHtml,
  fmtGs,
  fmtHMS,
  fmtHoursDec,
  generateDocId,
  generateEmployeeId,
  getCurrentWeekDates,
  getMonthDates,
  hasOpenPunch,
  localDateTimeToMs,
  makeMarkDocId,
  normalizeCi,
  nowTimeStr,
  SCHEMA_LIMITS,
  shiftDateStr,
  todayStr,
} from './utils';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

interface PulledSalaryContext {
  employeeId: string;
  periodStart: string;
  periodEnd: string;
  daysCount: number;
  normalSec: number;
  extraSec: number;
  previousBalance: number;
  pulledDates: string[];
  pulledMarkIds: string[];
  dayDetails: PayrollDayDetail[];
}

const MASTER_PIN = '5722677';
const ALT_ADMIN_PIN = '2026';
const DEFAULT_IPS_GS = 251848; // 9% del salario mínimo vigente PY (editable)
const CACHE_KEY = 'cp_py26_cache_v3';
const PENDING_SYNC_KEY = 'cp_py26_pending_sync_v1';
const MOB_KEY = 'cp_py26_mob_id';
const MOB_REMEMBERED_KEY = 'cp_py26_mob_remembered_v1';
const ADM_KEY = 'cp_py26_adm_ok';
const LAYOUT_KEY = 'cp_py26_layout';

interface PendingEmployeePatch {
  lastClosedDate: string;
  carryOverBalance: number;
  hourlyRate: number;
  overtimePct: number;
}

interface PendingAdminSync {
  payrolls: PayrollLiquidationDoc[];
  clearedMarkIds: string[];
  employeePatches: Record<string, PendingEmployeePatch>;
}

let mobRegHasIps = false;

type BaseMarkSlot = 'e1' | 's2' | 'e3' | 's4';
type ExtraMarkSlot = `ex_${number}_in` | `ex_${number}_out`;
type MarkSlot = BaseMarkSlot | ExtraMarkSlot;

function parseExtraSlot(slot: string): { idx: number; field: 'in' | 'out' } | null {
  const m = /^ex_(\d+)_(in|out)$/.exec(slot);
  if (!m) return null;
  const idx = Number(m[1]);
  if (!Number.isInteger(idx) || idx < 0 || idx >= 100) return null;
  return { idx, field: m[2] as 'in' | 'out' };
}

function isValidMarkSlot(slot: string): slot is MarkSlot {
  if (slot === 'e1' || slot === 's2' || slot === 'e3' || slot === 's4') return true;
  return parseExtraSlot(slot) !== null;
}

function getSlotDisplayName(slot: MarkSlot): string {
  if (slot === 'e1') return 'Ent. 1';
  if (slot === 's2') return 'Sal. 2';
  if (slot === 'e3') return 'Ent. 3';
  if (slot === 's4') return 'Sal. 4';
  const ex = parseExtraSlot(slot);
  if (ex) {
    return ex.field === 'in' ? `Ent. Extra ${ex.idx + 1}` : `Sal. Extra ${ex.idx + 1}`;
  }
  return slot;
}

function findOpenOvernightMark(empId: string, today: string): { dateStr: string; mark: AttendanceMarkDoc } | null {
  const yesterday = shiftDateStr(today, -1);
  const mk = state.marks[makeMarkDocId(empId, yesterday)];
  if (mk && hasOpenPunch(mk)) {
    return { dateStr: yesterday, mark: mk };
  }
  return null;
}

function formatTimeWithNextDayTag(timeStr: string | undefined, ts: number | undefined, anchorDate: string): string {
  if (!timeStr) return '—';
  if (typeof ts === 'number' && ts > 0) {
    const punchDate = dateStrFromMs(ts);
    if (punchDate > anchorDate) {
      const parts = punchDate.split('-');
      const shortDate = parts.length === 3 ? `${parts[2]}/${parts[1]}` : punchDate;
      return `${shortDate} ${timeStr} (+1d)`;
    }
  }
  return timeStr;
}

let activeCalEdit: { empId: string; date: string; slot: MarkSlot } | null = null;
let mobExtraUnlockedForKey = '';

// === Ranking & Gráficas State ===
let rankMode: RankingMode = 'emp';
let rankDateFilter: RankingDateFilter = 'range';
const rankSelectedByMode: Record<RankingMode, Set<string>> = {
  emp: new Set<string>(),
  sector: new Set<string>(),
};
const rankKnownByMode: Record<RankingMode, Set<string>> = {
  emp: new Set<string>(),
  sector: new Set<string>(),
};
let lastRankingSorted: RankingItem[] = [];
let lastRankingPeriodLabel = '';

// === Application State ===
let authResolved = false;
let currentUser: User | null = null;
let isCloudAdmin = false;
let fbConnected = false;
let unsubs: Unsubscribe[] = [];

let editId: string | null = null;
let gpsTimer: number | null = null;
let clockTimer: number | null = null;
let fpHoldTimer: number | null = null;
let fpHolding = false;
let lastCoords: { lat: number; lng: number; accuracy: number } | null = null;

// Pulled salary calculation cache
let pulledSalary: PulledSalaryContext = {
  employeeId: '',
  periodStart: todayStr(),
  periodEnd: todayStr(),
  daysCount: 0,
  normalSec: 0,
  extraSec: 0,
  previousBalance: 0,
  pulledDates: [],
  pulledMarkIds: [],
  dayDetails: [],
};
let payPaidManuallyEdited = false;
let activePaySheetDoc: ReceiptDocument | null = null;
let activePaySheetFilename = 'Hoja_Pago_Salario.html';

// PWA Install & Share State
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let isPwaInstalled = false;
let isIOSDevice = false;
let pwaShareTarget: 'mobile' | 'full' = 'mobile';

// Leaflet map handles
let map: L.Map | null = null;
let satGrp: L.LayerGroup | null = null;
let osmLay: L.TileLayer | null = null;
let mkLay: L.LayerGroup | null = null;
let poly: L.Polyline | null = null;
let gpsMode: GpsMode = 'live';
let centeredOnce = false;

let state: AppState = loadLocalCache();

function loadLocalCache(): AppState {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppState>;
      return {
        companyLogo: typeof parsed.companyLogo === 'string' ? parsed.companyLogo : '',
        rules: {
          wd: typeof parsed.rules?.wd === 'number' ? parsed.rules.wd : 8,
          sat: typeof parsed.rules?.sat === 'number' ? parsed.rules.sat : 8,
        },
        sectors: Array.isArray(parsed.sectors) && parsed.sectors.length ? parsed.sectors : [...DEFAULT_SECTORS],
        employees: Array.isArray(parsed.employees) ? parsed.employees : [],
        marks: parsed.marks && typeof parsed.marks === 'object' ? parsed.marks : {},
        gpsLive: parsed.gpsLive && typeof parsed.gpsLive === 'object' ? parsed.gpsLive : {},
        payrolls: Array.isArray(parsed.payrolls) ? parsed.payrolls : [],
        expenses: Array.isArray(parsed.expenses) ? parsed.expenses : [],
        adminEmails: Array.isArray(parsed.adminEmails) ? parsed.adminEmails : [],
      };
    }
  } catch {
    // Ignore corrupt cache
  }
  return {
    companyLogo: '',
    rules: { wd: 8, sat: 8 },
    sectors: [...DEFAULT_SECTORS],
    employees: [],
    marks: {},
    gpsLive: {},
    payrolls: [],
    expenses: [],
    adminEmails: [],
  };
}

function saveLocalCache(): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

function loadPendingAdminSync(): PendingAdminSync {
  try {
    const raw = localStorage.getItem(PENDING_SYNC_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PendingAdminSync>;
      return {
        payrolls: Array.isArray(parsed.payrolls) ? parsed.payrolls : [],
        clearedMarkIds: Array.isArray(parsed.clearedMarkIds) ? parsed.clearedMarkIds : [],
        employeePatches:
          parsed.employeePatches && typeof parsed.employeePatches === 'object' ? parsed.employeePatches : {},
      };
    }
  } catch {
    // ignore corrupt pending sync
  }
  return { payrolls: [], clearedMarkIds: [], employeePatches: {} };
}

function savePendingAdminSync(pending: PendingAdminSync): void {
  try {
    localStorage.setItem(PENDING_SYNC_KEY, JSON.stringify(pending));
  } catch {
    // ignore storage quota
  }
}

function unmarkClearedMarkId(markId: string): void {
  const pending = loadPendingAdminSync();
  if (!pending.clearedMarkIds.includes(markId)) return;
  pending.clearedMarkIds = pending.clearedMarkIds.filter((id) => id !== markId);
  savePendingAdminSync(pending);
}

async function hasActiveCloudAdminSilently(): Promise<boolean> {
  const activeUser = currentUser || auth.currentUser;
  if (!activeUser) return false;
  currentUser = activeUser;
  isCloudAdmin = await checkIsAdminUser(activeUser);
  updateConnectionBadges();
  return isCloudAdmin;
}

async function flushPendingAdminSync(): Promise<void> {
  if (!currentUser || !isCloudAdmin) return;
  const pending = loadPendingAdminSync();
  const hasWork =
    pending.payrolls.length > 0 ||
    pending.clearedMarkIds.length > 0 ||
    Object.keys(pending.employeePatches).length > 0;
  if (!hasWork) return;

  const remainingPayrolls: PayrollLiquidationDoc[] = [];
  for (const p of pending.payrolls) {
    try {
      const payload: Record<string, unknown> = {
        type: p.type,
        employeeId: p.employeeId,
        ownerUid: p.ownerUid || currentUser.uid,
        empName: p.empName,
        empCi: p.empCi,
        sector: p.sector,
        periodStart: p.periodStart,
        periodEnd: p.periodEnd,
        daysCount: p.daysCount,
        normalSec: p.normalSec,
        extraSec: p.extraSec,
        hourlyRate: p.hourlyRate,
        overtimePct: p.overtimePct,
        normalSubtotal: p.normalSubtotal,
        extraSubtotal: p.extraSubtotal,
        previousBalance: p.previousBalance,
        ipsDeduction: p.ipsDeduction,
        netTotal: p.netTotal,
        ipsApplied: p.ipsApplied,
        summary: p.summary.slice(0, SCHEMA_LIMITS.SUMMARY_MAX),
        createdAt: serverTimestamp(),
      };
      if (typeof p.advanceAmount === 'number' && p.advanceAmount > 0) {
        payload.advanceAmount = Math.max(0, Math.round(p.advanceAmount));
      }
      if (p.paidDate && SCHEMA_LIMITS.DATE_PATTERN.test(p.paidDate)) payload.paidDate = p.paidDate;
      if (typeof p.paidAmount === 'number') payload.paidAmount = Math.max(0, Math.round(p.paidAmount));
      if (typeof p.remainingBalance === 'number') payload.remainingBalance = Math.round(p.remainingBalance);
      if (Array.isArray(p.dayDetails) && p.dayDetails.length > 0) payload.dayDetails = p.dayDetails.slice(0, 120);
      await setDoc(doc(db, 'payrolls', p.id), payload);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `payrolls/${p.id}`);
      remainingPayrolls.push(p);
    }
  }

  const remainingMarks: string[] = [];
  for (const markId of pending.clearedMarkIds) {
    try {
      await deleteDoc(doc(db, 'marks', markId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `marks/${markId}`);
      remainingMarks.push(markId);
    }
  }

  const remainingEmpPatches: Record<string, PendingEmployeePatch> = {};
  for (const [empId, patch] of Object.entries(pending.employeePatches)) {
    try {
      await updateDoc(doc(db, 'employees', empId), {
        lastClosedDate: patch.lastClosedDate,
        carryOverBalance: patch.carryOverBalance,
        hourlyRate: patch.hourlyRate,
        overtimePct: patch.overtimePct,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `employees/${empId}`);
      remainingEmpPatches[empId] = patch;
    }
  }

  savePendingAdminSync({
    payrolls: remainingPayrolls,
    clearedMarkIds: remainingMarks,
    employeePatches: remainingEmpPatches,
  });
}

function getAllSectors(): string[] {
  const set = new Set<string>([...DEFAULT_SECTORS, ...(state.sectors || [])]);
  for (const e of state.employees) {
    if (e.sector) set.add(e.sector.trim());
  }
  for (const ex of state.expenses) {
    if (ex.sector) set.add(ex.sector.trim());
  }
  return Array.from(set).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

// === DOM Helpers ===
const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

// === Non-blocking Toast & Modal UI ===
function showToast(message: string, kind: 'ok' | 'err' | 'info' = 'info'): void {
  const host = $('toastHost');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `cp-toast cp-toast-${kind}`;
  el.textContent = message;
  host.appendChild(el);
  window.setTimeout(() => {
    el.style.opacity = '0';
    window.setTimeout(() => el.remove(), 250);
  }, 3400);
}

interface ModalOptions {
  title: string;
  body: string;
  inputLabel?: string;
  inputPlaceholder?: string;
  inputType?: string;
  inputMaxLength?: number;
  defaultValue?: string;
  input2Label?: string;
  input2Placeholder?: string;
  input2Type?: string;
  input2MaxLength?: number;
  defaultValue2?: string;
  confirmText?: string;
  confirmClass?: string;
  cancelText?: string;
}

function openModal(opts: ModalOptions): Promise<string | [string, string] | boolean | null> {
  return new Promise((resolve) => {
    const overlay = $('cpModal');
    const titleEl = $('cpModalTitle');
    const bodyEl = $('cpModalBody');
    const inputWrap = $('cpModalInputWrap');
    const inputLbl = $('cpModalInputLbl');
    const inputEl = $<HTMLInputElement>('cpModalInput');
    const input2Wrap = $('cpModalInput2Wrap');
    const input2Lbl = $('cpModalInput2Lbl');
    const input2El = $<HTMLInputElement>('cpModalInput2');
    const okBtn = $<HTMLButtonElement>('cpModalOk');
    const cancelBtn = $<HTMLButtonElement>('cpModalCancel');

    if (
      !overlay || !titleEl || !bodyEl || !inputWrap || !inputLbl || !inputEl ||
      !input2Wrap || !input2Lbl || !input2El || !okBtn || !cancelBtn
    ) {
      resolve(null);
      return;
    }

    titleEl.textContent = opts.title;
    bodyEl.textContent = opts.body;
    okBtn.textContent = opts.confirmText || 'Confirmar';
    okBtn.className = `btn ${opts.confirmClass || 'btn-pri'}`;
    cancelBtn.textContent = opts.cancelText || 'Cancelar';

    const hasInput1 = Boolean(opts.inputLabel);
    const hasInput2 = Boolean(opts.input2Label);
    inputWrap.classList.toggle('hidden', !hasInput1);
    input2Wrap.classList.toggle('hidden', !hasInput2);

    if (hasInput1) {
      inputLbl.textContent = opts.inputLabel || '';
      inputEl.type = opts.inputType || 'text';
      inputEl.placeholder = opts.inputPlaceholder || '';
      inputEl.value = opts.defaultValue || '';
      if (opts.inputMaxLength) inputEl.maxLength = opts.inputMaxLength;
      else inputEl.removeAttribute('maxlength');
    }

    if (hasInput2) {
      input2Lbl.textContent = opts.input2Label || '';
      input2El.type = opts.input2Type || 'text';
      input2El.placeholder = opts.input2Placeholder || '';
      input2El.value = opts.defaultValue2 || '';
      if (opts.input2MaxLength) input2El.maxLength = opts.input2MaxLength;
      else input2El.removeAttribute('maxlength');
    }

    overlay.classList.remove('hidden');
    if (hasInput1) window.setTimeout(() => inputEl.focus(), 40);

    const submitVal = () => {
      if (hasInput1 && hasInput2) return [inputEl.value.trim(), input2El.value.trim()] as [string, string];
      if (hasInput1) return inputEl.value.trim();
      return true;
    };

    const cleanup = (val: string | [string, string] | boolean | null) => {
      overlay.classList.add('hidden');
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      inputEl.onkeydown = null;
      input2El.onkeydown = null;
      resolve(val);
    };

    okBtn.onclick = () => cleanup(submitVal());
    cancelBtn.onclick = () => cleanup(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        cleanup(submitVal());
      } else if (e.key === 'Escape') {
        cleanup(null);
      }
    };
    inputEl.onkeydown = onKey;
    input2El.onkeydown = onKey;
  });
}

// === PWA Install & Share Center ===
function getShareBaseOrigin(): string {
  const origin = window.location.origin;
  if (origin.includes('://ais-dev-')) {
    return origin.replace('://ais-dev-', '://ais-pre-');
  }
  return origin;
}

function getShareUrl(target: 'mobile' | 'full' = pwaShareTarget): string {
  const base = getShareBaseOrigin();
  return target === 'mobile' ? `${base}/?mode=mobile` : `${base}/`;
}

function updatePwaInstallButtons(): void {
  const mobBanner = $('mobInstallBanner');
  const mobIconAuth = $('mobInstallIconAuth');
  const mobIconApp = $('mobInstallIconApp');
  const installBtn = $('pwaInstallNowBtn');
  const hintEl = $('pwaInstallHint');
  const newTabLink = $<HTMLAnchorElement>('pwaOpenNewTab');

  if (mobBanner) {
    mobBanner.classList.toggle('hidden', isPwaInstalled);
    if (!isPwaInstalled) {
      if (deferredInstallPrompt) {
        mobBanner.textContent = '📲 Instalar App CARL PETERS en este Teléfono';
      } else if (isIOSDevice) {
        mobBanner.textContent = '📲 Cómo instalar en iPhone / iPad';
      } else {
        mobBanner.textContent = '📲 Instalar App / Compartir Enlace APK';
      }
    }
  }

  if (mobIconAuth) mobIconAuth.classList.toggle('hidden', isPwaInstalled);
  if (mobIconApp) mobIconApp.classList.toggle('hidden', isPwaInstalled);

  const inIframe = window.self !== window.top;
  if (newTabLink) {
    newTabLink.href = getShareUrl('mobile');
    newTabLink.classList.toggle('hidden', !inIframe || isPwaInstalled);
  }

  if (installBtn && hintEl) {
    if (isPwaInstalled) {
      installBtn.textContent = '✓ App ya instalada en este dispositivo';
      installBtn.className = 'btn btn-ok';
      hintEl.textContent = 'Esta aplicación ya se ejecuta como app instalada (modo independiente).';
    } else if (deferredInstallPrompt) {
      installBtn.textContent = '📲 Instalar App Ahora (1 toque)';
      installBtn.className = 'btn btn-ok';
      hintEl.textContent = 'Tu navegador está listo para instalar CARL PETERS como aplicación en la pantalla de inicio.';
    } else if (isIOSDevice) {
      installBtn.textContent = '📲 Ver pasos para instalar en iPhone / iPad';
      installBtn.className = 'btn btn-warn';
      hintEl.innerHTML =
        '<strong>En Safari (iPhone/iPad):</strong><br/>1. Toca el botón <strong>Compartir</strong>.<br/>2. Baja y elige <strong>Agregar a pantalla de inicio</strong>.<br/>3. Toca <strong>Agregar</strong>.';
    } else if (inIframe) {
      installBtn.textContent = '📲 Instalar desde pestaña principal';
      installBtn.className = 'btn btn-warn';
      hintEl.textContent =
        'En la vista previa embebida el navegador bloquea la instalación directa. Abre el enlace en una pestaña nueva o escanéalo desde el teléfono (Chrome/Edge → "Instalar aplicación").';
    } else {
      installBtn.textContent = '📲 Instalar en este Dispositivo';
      installBtn.className = 'btn btn-warn';
      hintEl.textContent =
        'En Android (Chrome): menú ⋮ → "Instalar aplicación". En iPhone (Safari): Compartir → "Agregar a pantalla de inicio".';
    }
  }
}

async function renderPwaShareContent(): Promise<void> {
  const url = getShareUrl(pwaShareTarget);
  const urlInput = $<HTMLInputElement>('pwaShareUrl');
  const waLink = $<HTMLAnchorElement>('pwaWaLink');
  const qrCanvas = $<HTMLCanvasElement>('pwaQrCanvas');
  const tMob = $('pwaTargetMob');
  const tFull = $('pwaTargetFull');
  const webShareBtn = $('pwaWebShareBtn');

  if (tMob) tMob.classList.toggle('active', pwaShareTarget === 'mobile');
  if (tFull) tFull.classList.toggle('active', pwaShareTarget === 'full');
  if (urlInput) urlInput.value = url;

  if (waLink) {
    const msg =
      pwaShareTarget === 'mobile'
        ? `CARL PETERS — App de Marcación de Obra:\nAbre este enlace en tu celular e instálala en la pantalla de inicio:\n${url}`
        : `CARL PETERS — Panel Web & Asistencia:\n${url}`;
    waLink.href = `https://wa.me/?text=${encodeURIComponent(msg)}`;
  }

  if (webShareBtn) {
    webShareBtn.classList.toggle('hidden', typeof navigator.share !== 'function');
  }

  if (qrCanvas) {
    try {
      await QRCode.toCanvas(qrCanvas, url, {
        width: 168,
        margin: 1,
        color: { dark: '#0f172a', light: '#ffffff' },
      });
    } catch {
      // ignore
    }
  }
  updatePwaInstallButtons();
}

function setPwaShareTarget(target: 'mobile' | 'full'): void {
  pwaShareTarget = target;
  void renderPwaShareContent();
}

function openPwaShareModal(): void {
  const modal = $('pwaModal');
  if (!modal) return;
  modal.classList.remove('hidden');
  void renderPwaShareContent();
}

function closePwaShareModal(): void {
  $('pwaModal')?.classList.add('hidden');
}

async function handleMobileInstallAction(): Promise<void> {
  if (deferredInstallPrompt) {
    await triggerPwaInstall();
    return;
  }
  openPwaShareModal();
}

async function triggerPwaInstall(): Promise<void> {
  if (isPwaInstalled) {
    showToast('La aplicación ya está instalada en este dispositivo', 'ok');
    return;
  }
  if (deferredInstallPrompt) {
    try {
      await deferredInstallPrompt.prompt();
      const { outcome } = await deferredInstallPrompt.userChoice;
      if (outcome === 'accepted') {
        isPwaInstalled = true;
        deferredInstallPrompt = null;
        showToast('¡App CARL PETERS instalada correctamente!', 'ok');
      } else {
        showToast('Instalación cancelada', 'info');
      }
      updatePwaInstallButtons();
    } catch (err) {
      showToast(`Error al instalar: ${err instanceof Error ? err.message : 'reintenta'}`, 'err');
    }
    return;
  }
  if (isIOSDevice) {
    showToast('En Safari: toca Compartir y luego "Agregar a pantalla de inicio"', 'info');
    return;
  }
  showToast('Abre el enlace en Chrome/Edge móvil y elige "Instalar aplicación"', 'info');
}

async function copyPwaLink(): Promise<void> {
  const url = getShareUrl(pwaShareTarget);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url);
    } else {
      const inp = $<HTMLInputElement>('pwaShareUrl');
      if (inp) {
        inp.select();
        document.execCommand('copy');
      }
    }
    showToast('Enlace copiado al portapapeles', 'ok');
  } catch {
    showToast('Selecciona y copia el enlace manualmente', 'info');
  }
}

async function sharePwaNative(): Promise<void> {
  if (typeof navigator.share !== 'function') {
    await copyPwaLink();
    return;
  }
  try {
    await navigator.share({
      title: 'CARL PETERS — App de Marcación',
      text: 'Instala la app CARL PETERS para marcar asistencia y GPS en obra:',
      url: getShareUrl(pwaShareTarget),
    });
  } catch {
    // cancelled
  }
}

function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
}

async function downloadInstallPackage(): Promise<void> {
  const mobileUrl = getShareUrl('mobile');
  let qrDataUrl = '';
  try {
    qrDataUrl = await QRCode.toDataURL(mobileUrl, {
      width: 240,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
  } catch {
    qrDataUrl = '';
  }

  const logoSrc = state.companyLogo || `${getShareBaseOrigin()}/icon-192.png`;
  const html = `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<title>Instalar CARL PETERS — Marcación de Obra</title>
<style>body{margin:0;background:#0f172a;color:#0f172a;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px}.card{background:#fff;border-radius:18px;max-width:400px;width:100%;padding:22px;text-align:center}.logo{height:60px;max-width:140px;object-fit:contain;margin:0 auto 10px;display:block}.btn{display:block;background:#2563eb;color:#fff;text-decoration:none;font-weight:800;padding:13px 16px;border-radius:10px;font-size:14px;margin-bottom:14px}.qr{width:200px;height:200px;margin:8px auto;display:block;border:1px solid #e2e8f0;border-radius:12px;padding:6px}.steps{text-align:left;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px;font-size:12px;line-height:1.55}</style>
</head><body><div class="card"><img class="logo" src="${escapeHtml(logoSrc)}" alt="CARL PETERS"/><h1>CARL PETERS — App del Personal</h1><a class="btn" href="${escapeHtml(mobileUrl)}">📲 Abrir e Instalar App de Marcación</a>${qrDataUrl ? `<img class="qr" src="${qrDataUrl}" alt="QR"/>` : ''}<div class="steps"><strong>Android (Chrome):</strong> Abre el enlace → Toca <strong>Instalar App</strong> o menú ⋮ → <em>Instalar aplicación</em>.<br/><br/><strong>iPhone (Safari):</strong> Abre en Safari → <strong>Compartir</strong> → <em>Agregar a pantalla de inicio</em>.</div></div></body></html>`;

  triggerFileDownload('CARL-PETERS-Instalar-APK.html', html, 'text/html;charset=utf-8');
  showToast('Paquete instalador descargado (CARL-PETERS-Instalar-APK.html)', 'ok');
}

function downloadPwaManifest(): void {
  const base = getShareBaseOrigin();
  const manifestObj = {
    id: '/',
    name: 'CARL PETERS — Asistencia & Nómina PY 2026',
    short_name: 'CARL PETERS',
    start_url: `${base}/?mode=mobile`,
    scope: `${base}/`,
    display: 'standalone',
    background_color: '#0f172a',
    theme_color: '#0f172a',
    icons: [
      { src: `${base}/icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: `${base}/icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: `${base}/icon-maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
  triggerFileDownload('carl-peters-manifest.json', JSON.stringify(manifestObj, null, 2), 'application/manifest+json;charset=utf-8');
  showToast('Manifiesto PWA descargado', 'ok');
}

function initPwaListeners(): void {
  isPwaInstalled =
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;
  isIOSDevice = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());

  window.addEventListener('beforeinstallprompt', (e: Event) => {
    e.preventDefault();
    deferredInstallPrompt = e as BeforeInstallPromptEvent;
    updatePwaInstallButtons();
  });

  window.addEventListener('appinstalled', () => {
    isPwaInstalled = true;
    deferredInstallPrompt = null;
    updatePwaInstallButtons();
    showToast('¡CARL PETERS instalada en el dispositivo!', 'ok');
  });

  const syncOnline = () => {
    const bar = $('offlineBar');
    if (bar) bar.classList.toggle('hidden', navigator.onLine);
  };
  window.addEventListener('online', syncOnline);
  window.addEventListener('offline', syncOnline);
  syncOnline();
  updatePwaInstallButtons();

  try {
    registerSW({ immediate: true });
  } catch {
    // non-critical
  }
}

// === Status & Auth UI ===
function updateConnectionBadges(): void {
  const fbBadge = $('fbBadge');
  const mobAuthLive = $('mobAuthLive');
  const mobLiveTag = $('mobLiveTag');
  const googleAuthBtn = $<HTMLButtonElement>('googleAuthBtn');
  const mobGoogleCard = $('mobGoogleCard');
  const mobGoogleVerifyMsg = $('mobGoogleVerifyMsg');
  const mobGoogleBtn = $('mobGoogleBtn');
  const mobAuthCard = $('mobAuthCard');
  const mobGoogleEmail = $('mobGoogleEmail');
  const admGoogleStatus = $('admGoogleStatus');
  const signedInVerified = Boolean(currentUser && currentUser.emailVerified);

  if (!authResolved) {
    if (fbBadge) {
      fbBadge.className = 'b-off';
      fbBadge.textContent = '⏳ Verificando sesión...';
    }
    if (googleAuthBtn) {
      googleAuthBtn.textContent = '⏳ Verificando sesión...';
      googleAuthBtn.className = 'btn btn-dark';
      googleAuthBtn.disabled = true;
    }
    if (admGoogleStatus) {
      admGoogleStatus.textContent = 'Verificando sesión de Google guardada...';
      admGoogleStatus.style.color = '#64748b';
    }
    if (mobGoogleCard && mobAuthCard) {
      mobGoogleCard.classList.remove('hidden');
      mobAuthCard.classList.add('hidden');
    }
    if (mobGoogleVerifyMsg) mobGoogleVerifyMsg.textContent = 'Verificando sesión de Google guardada...';
    if (mobGoogleBtn) mobGoogleBtn.classList.add('hidden');
    if (mobAuthLive) {
      mobAuthLive.className = 'live-tag off';
      mobAuthLive.textContent = '● VERIFICANDO SESIÓN...';
    }
    if (mobLiveTag) {
      mobLiveTag.className = 'live-tag off';
      mobLiveTag.textContent = '● VERIFICANDO SESIÓN...';
    }
    return;
  }

  if (fbBadge) {
    if (signedInVerified && fbConnected) {
      fbBadge.className = 'b-on';
      fbBadge.textContent = isCloudAdmin ? '● Firestore EN VIVO (Admin)' : '● Firestore EN VIVO';
    } else if (signedInVerified) {
      fbBadge.className = 'b-off';
      fbBadge.textContent = 'Sincronizando Firestore...';
    } else {
      fbBadge.className = 'b-off';
      fbBadge.textContent = '● Conectar Google para En Vivo';
    }
  }

  if (googleAuthBtn) {
    googleAuthBtn.disabled = false;
    if (currentUser) {
      googleAuthBtn.textContent = `Salir Google (${currentUser.email?.split('@')[0] || 'cuenta'})`;
      googleAuthBtn.className = 'btn btn-dark';
    } else {
      googleAuthBtn.textContent = '🔐 Conectar Google';
      googleAuthBtn.className = 'btn btn-ok';
    }
  }

  if (admGoogleStatus) {
    if (currentUser) {
      admGoogleStatus.textContent = isCloudAdmin
        ? `Sesión Google Admin activa: ${currentUser.email}`
        : `Sesión Google activa: ${currentUser.email} (sin rol Admin en nube)`;
      admGoogleStatus.style.color = isCloudAdmin ? '#16a34a' : '#d97706';
    } else {
      admGoogleStatus.textContent = 'Inicia sesión con Google para sincronizar en vivo con Firestore.';
      admGoogleStatus.style.color = '#64748b';
    }
  }

  if (mobGoogleCard && mobAuthCard) {
    mobGoogleCard.classList.toggle('hidden', signedInVerified);
    mobAuthCard.classList.toggle('hidden', !signedInVerified);
  }
  if (mobGoogleVerifyMsg) {
    mobGoogleVerifyMsg.textContent = 'Inicia sesión con tu cuenta de Google para marcar horas y enviar GPS en tiempo real.';
  }
  if (mobGoogleBtn) {
    mobGoogleBtn.classList.toggle('hidden', signedInVerified);
  }
  if (mobGoogleEmail) mobGoogleEmail.textContent = currentUser?.email ? `Cuenta: ${currentUser.email}` : '';

  if (mobAuthLive) {
    mobAuthLive.className = signedInVerified ? 'live-tag on' : 'live-tag off';
    mobAuthLive.textContent = signedInVerified
      ? fbConnected ? '● EN VIVO • Firestore' : '● CONECTANDO...'
      : '● SIN CONEXIÓN (Conectar Google)';
  }
  if (mobLiveTag) {
    mobLiveTag.className = signedInVerified && fbConnected ? 'live-tag on' : 'live-tag off';
    mobLiveTag.textContent = signedInVerified && fbConnected
      ? isCloudAdmin ? '● EN VIVO • Admin / Simulador' : '● EN VIVO • Funcionario'
      : '● OFFLINE • Sin sincronización';
  }
}

async function handleGoogleAuthToggle(): Promise<void> {
  if (!authResolved) return;
  if (currentUser) {
    try {
      localStorage.removeItem(MOB_KEY);
      sessionStorage.removeItem(MOB_KEY);
      mobExtraUnlockedForKey = '';
      await signOutGoogle();
      showToast('Sesión de Google cerrada', 'info');
    } catch (err) {
      showToast(`Error al cerrar sesión: ${err instanceof Error ? err.message : String(err)}`, 'err');
    }
    return;
  }
  await triggerGoogleSignIn();
}

function isBootstrappedEmail(email?: string | null): boolean {
  return (email || '').trim().toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase();
}

async function triggerGoogleSignIn(): Promise<void> {
  try {
    const user = await signInWithGoogle();
    currentUser = user;
    isCloudAdmin = await checkIsAdminUser(user);
    updateConnectionBadges();
    showToast(`Conectado como ${user.email || 'usuario'}`, 'ok');
    if (isCloudAdmin) {
      const wasLocked = localStorage.getItem(ADM_KEY) !== '1';
      localStorage.setItem(ADM_KEY, '1');
      syncAdminLockUI();
      if (wasLocked) openTab('portada');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('popup-closed-by-user')) {
      showToast(`No se pudo iniciar sesión con Google: ${msg}`, 'err');
    }
  }
}

// === Firestore Real-Time Subscriptions ===
function detachListeners(): void {
  for (const unsub of unsubs) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  unsubs = [];
  fbConnected = false;
}

const ADMIN_EMAIL_PATTERN = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

async function checkIsAdminUser(user: User): Promise<boolean> {
  if (!user.emailVerified) return false;
  if (isBootstrappedEmail(user.email)) return true;
  try {
    const uidSnap = await getDoc(doc(db, 'admins', user.uid));
    if (uidSnap.exists()) return true;
  } catch {
    // ignore and check email registry
  }
  const normalizedEmail = (user.email || '').trim().toLowerCase();
  if (normalizedEmail && ADMIN_EMAIL_PATTERN.test(normalizedEmail)) {
    try {
      const emailSnap = await getDoc(doc(db, 'adminEmails', normalizedEmail));
      if (emailSnap.exists()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function ensureCloudAdminSession(actionLabel: string): Promise<boolean> {
  const existingUser = currentUser || auth.currentUser;
  if (existingUser) {
    currentUser = existingUser;
    isCloudAdmin = await checkIsAdminUser(existingUser);
    updateConnectionBadges();
    if (isCloudAdmin) return true;
  }

  const wrongAccountMsg = existingUser?.email
    ? `Estás conectado con ${existingUser.email}, que todavía no está autorizada como Administrador. Cambia a una cuenta Google Administradora autorizada o agrega este correo en Configuración → Administradores Autorizados para ${actionLabel}.`
    : `Para ${actionLabel}, inicia sesión con tu cuenta Google de Administrador autorizada.`;

  const proceed = await openModal({
    title: existingUser ? 'Cuenta Google Administradora requerida' : 'Conectar Google Administrador',
    body: wrongAccountMsg,
    confirmText: existingUser ? '🔄 Cambiar Cuenta Google' : '🔐 Conectar con Google',
    confirmClass: 'btn-ok',
  });
  if (!proceed) return false;

  try {
    const signedUser = await signInWithGoogle();
    currentUser = signedUser;
    isCloudAdmin = await checkIsAdminUser(signedUser);
    updateConnectionBadges();
    if (!isCloudAdmin) {
      showToast(
        `La cuenta ${signedUser.email || ''} aún no está autorizada. Agrégala en Configuración → Administradores Autorizados.`,
        'err'
      );
      return false;
    }
    localStorage.setItem(ADM_KEY, '1');
    syncAdminLockUI();
    await attachFirestoreListeners(signedUser);
    showToast(`✓ Sesión Google Admin verificada (${signedUser.email})`, 'ok');
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('popup-closed-by-user')) {
      showToast(`No se pudo conectar Google Administrador: ${msg}`, 'err');
    }
    return false;
  }
}

async function attachFirestoreListeners(user: User): Promise<void> {
  detachListeners();
  isCloudAdmin = await checkIsAdminUser(user);
  updateConnectionBadges();
  if (isCloudAdmin) {
    void flushPendingAdminSync();
  }

  // 1. Company Settings (/settings/company)
  unsubs.push(
    onSnapshot(
      doc(db, 'settings', 'company'),
      (snap) => {
        fbConnected = true;
        if (snap.exists()) {
          const d = snap.data();
          state.companyLogo = typeof d.companyLogo === 'string' ? d.companyLogo : '';
          state.rules = {
            wd: typeof d.wd === 'number' ? d.wd : 8,
            sat: typeof d.sat === 'number' ? d.sat : 8,
          };
          if (Array.isArray(d.sectors) && d.sectors.length) {
            state.sectors = d.sectors.filter((s): s is string => typeof s === 'string');
          }
          saveLocalCache();
          renderAll();
        }
        updateConnectionBadges();
      },
      (error) => handleFirestoreError(error, OperationType.GET, 'settings/company')
    )
  );

  // 2. Employees
  const empCol = collection(db, 'employees');
  const empByOwnerQ = isCloudAdmin ? empCol : query(empCol, where('ownerUid', '==', user.uid));
  let ownerEmps: EmployeeDoc[] = [];
  let emailEmps: EmployeeDoc[] = [];

  const mergeEmployees = () => {
    const pending = loadPendingAdminSync();
    const mapById = new Map<string, EmployeeDoc>();
    for (const e of ownerEmps) mapById.set(e.id, e);
    for (const e of emailEmps) mapById.set(e.id, e);
    state.employees = Array.from(mapById.values())
      .map((e) => {
        const patch = pending.employeePatches[e.id];
        return patch ? { ...e, ...patch } : e;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    saveLocalCache();
    renderAll();
  };

  unsubs.push(
    onSnapshot(
      empByOwnerQ,
      (snap) => {
        fbConnected = true;
        ownerEmps = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<EmployeeDoc, 'id'>) }));
        mergeEmployees();
        updateConnectionBadges();
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'employees')
    )
  );

  if (!isCloudAdmin && user.email) {
    unsubs.push(
      onSnapshot(
        query(empCol, where('email', '==', user.email)),
        (snap) => {
          emailEmps = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<EmployeeDoc, 'id'>) }));
          mergeEmployees();
        },
        (error) => handleFirestoreError(error, OperationType.LIST, 'employees')
      )
    );
  }

  // 3. Attendance Marks
  const marksCol = collection(db, 'marks');
  const marksQ = isCloudAdmin ? marksCol : query(marksCol, where('ownerUid', '==', user.uid));
  unsubs.push(
    onSnapshot(
      marksQ,
      (snap) => {
        fbConnected = true;
        const pending = loadPendingAdminSync();
        const clearedSet = new Set(pending.clearedMarkIds);
        const nextMarks: Record<string, AttendanceMarkDoc> = {};
        snap.docs.forEach((d) => {
          if (clearedSet.has(d.id)) return;
          nextMarks[d.id] = { id: d.id, ...(d.data() as Omit<AttendanceMarkDoc, 'id'>) };
        });
        state.marks = nextMarks;
        saveLocalCache();
        syncGlobalMarksDependents();
        updateConnectionBadges();
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'marks')
    )
  );

  // 4. Live GPS
  const gpsCol = collection(db, 'gpsLive');
  const gpsQ = isCloudAdmin ? gpsCol : query(gpsCol, where('ownerUid', '==', user.uid));
  unsubs.push(
    onSnapshot(
      gpsQ,
      (snap) => {
        fbConnected = true;
        const nextLive: Record<string, GpsLiveDoc> = {};
        snap.docs.forEach((d) => {
          nextLive[d.id] = d.data() as GpsLiveDoc;
        });
        state.gpsLive = nextLive;
        saveLocalCache();
        if (map && gpsMode === 'live') {
          void refreshGps(false);
        }
        updateConnectionBadges();
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'gpsLive')
    )
  );

  // 5. Payroll Liquidations
  const payCol = collection(db, 'payrolls');
  const payQ = isCloudAdmin ? payCol : query(payCol, where('ownerUid', '==', user.uid));
  unsubs.push(
    onSnapshot(
      payQ,
      (snap) => {
        fbConnected = true;
        const pending = loadPendingAdminSync();
        const payMap = new Map<string, PayrollLiquidationDoc>();
        snap.docs.forEach((d) => {
          payMap.set(d.id, { id: d.id, ...(d.data() as Omit<PayrollLiquidationDoc, 'id'>) });
        });
        for (const lp of pending.payrolls) {
          if (!payMap.has(lp.id)) payMap.set(lp.id, lp);
        }
        state.payrolls = Array.from(payMap.values()).sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
        saveLocalCache();
        renderPayrollHistory();
        renderExtractos();
        renderCal();
        renderRanking();
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'payrolls')
    )
  );

  // 6. Immutable Manual Expenses (Admin only)
  if (isCloudAdmin) {
    unsubs.push(
      onSnapshot(
        collection(db, 'expenses'),
        (snap) => {
          fbConnected = true;
          state.expenses = snap.docs
            .map((d) => ({ id: d.id, ...(d.data() as Omit<ManualExpenseDoc, 'id'>) }))
            .sort((a, b) => b.date.localeCompare(a.date));
          saveLocalCache();
          renderSectorDropdowns();
          renderExpenses();
          renderExtractos();
          renderRanking();
        },
        (error) => handleFirestoreError(error, OperationType.LIST, 'expenses')
      )
    );
    // 7. Authorized Admin Emails (Admin only)
    unsubs.push(
      onSnapshot(
        collection(db, 'adminEmails'),
        (snap) => {
          fbConnected = true;
          state.adminEmails = snap.docs
            .map((d) => ({ ...(d.data() as AdminEmailDoc), email: d.id }))
            .sort((a, b) => a.email.localeCompare(b.email));
          saveLocalCache();
          renderAuthorizedAdmins();
        },
        (error) => handleFirestoreError(error, OperationType.LIST, 'adminEmails')
      )
    );
  }
}

function renderAuthorizedAdmins(): void {
  const body = $('cfgAdminBody');
  const countEl = $('cfgAdminCount');
  if (!body) return;

  const extras = (state.adminEmails || []).filter(
    (a) => a.email.toLowerCase() !== BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase()
  );
  const totalCount = 1 + extras.length;
  if (countEl) {
    countEl.textContent =
      totalCount === 1 ? '1 principal' : `${totalCount} administradores activos`;
  }

  const primaryRow = `<tr>
    <td><strong>${escapeHtml(BOOTSTRAPPED_ADMIN_EMAIL)}</strong></td>
    <td>Administrador Principal</td>
    <td><span class="pill-ok">✓ Acceso Total</span></td>
    <td style="color:#94a3b8;font-size:11px">Principal</td>
  </tr>`;

  const extraRows = extras.map(
    (a) => `<tr>
      <td><strong>${escapeHtml(a.email)}</strong></td>
      <td>${escapeHtml(a.label || 'Administrador Autorizado')}</td>
      <td><span class="pill-ok">✓ Acceso Total</span></td>
      <td><button type="button" class="btn btn-err btn-sm" onclick="removeAuthorizedAdmin('${escapeHtml(a.email)}')">🗑️ Quitar</button></td>
    </tr>`
  );

  body.innerHTML = primaryRow + extraRows.join('');
}

async function addAuthorizedAdmin(): Promise<void> {
  if (!(await ensureCloudAdminSession('autorizar nuevos administradores'))) return;
  if (!currentUser) return;

  const emailEl = $<HTMLInputElement>('cfgAdminEmail');
  const labelEl = $<HTMLInputElement>('cfgAdminLabel');
  const email = (emailEl?.value || '').trim().toLowerCase();
  const label = (labelEl?.value || 'Administrador').trim().slice(0, 80);

  if (!email || email.length < 5 || email.length > 120 || !ADMIN_EMAIL_PATTERN.test(email)) {
    showToast('Ingresa un correo Google válido (ej. admin@gmail.com)', 'err');
    return;
  }
  if (email === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase()) {
    showToast('Ese correo ya es el Administrador Principal', 'info');
    return;
  }

  const addedBy = (currentUser.email || BOOTSTRAPPED_ADMIN_EMAIL).trim().slice(0, 120);
  try {
    await setDoc(doc(db, 'adminEmails', email), {
      email,
      label,
      addedBy,
      createdAt: serverTimestamp(),
    });
    if (emailEl) emailEl.value = '';
    if (labelEl) labelEl.value = '';
    showToast(`✓ ${email} autorizado como Administrador con acceso completo`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `adminEmails/${email}`);
    showToast('No se pudo autorizar el correo en Firestore', 'err');
  }
}

async function removeAuthorizedAdmin(emailKey: string): Promise<void> {
  if (!(await ensureCloudAdminSession('quitar administradores'))) return;
  const email = (emailKey || '').trim().toLowerCase();
  if (!email || !ADMIN_EMAIL_PATTERN.test(email)) return;
  if (email === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase()) {
    showToast('No se puede quitar el Administrador Principal', 'err');
    return;
  }
  const ok = await openModal({
    title: 'Quitar Administrador Autorizado',
    body: `¿Deseas revocar los permisos de Administrador a ${email}?`,
    confirmText: 'Sí, quitar',
    confirmClass: 'btn-err',
  });
  if (!ok) return;

  try {
    await deleteDoc(doc(db, 'adminEmails', email));
    showToast(`✓ Permiso de administrador revocado para ${email}`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `adminEmails/${email}`);
    showToast('No se pudo revocar el permiso en Firestore', 'err');
  }
}

// === Branding & Direct Mobile Logo Picker ===
function applyBrandingAndRules(): void {
  const hasCustomLogo = Boolean(state.companyLogo);
  const logo = state.companyLogo || '/icon-192.png';
  const topLogo = $<HTMLImageElement>('topLogo');
  const cfgLogo = $<HTMLImageElement>('cfgLogo');
  const calPrintLogo = $<HTMLImageElement>('calPrintLogo');
  const mobAuthLogo = $<HTMLImageElement>('mobAuthLogo');
  const mobHeadLogo = $<HTMLImageElement>('mobHeadLogo');
  const cfgLogoStatus = $('cfgLogoStatus');

  if (topLogo) topLogo.src = logo;
  if (cfgLogo) cfgLogo.src = logo;
  if (calPrintLogo) calPrintLogo.src = logo;
  if (mobAuthLogo) mobAuthLogo.src = logo;
  if (mobHeadLogo) mobHeadLogo.src = logo;
  if (cfgLogoStatus) {
    cfgLogoStatus.className = hasCustomLogo ? 'pill-ok' : 'pill-gray';
    cfgLogoStatus.textContent = hasCustomLogo ? '✓ Logo personalizado activo' : 'Logo por defecto';
  }

  const wdEl = $<HTMLInputElement>('cfgWd');
  const satEl = $<HTMLInputElement>('cfgSat');
  if (wdEl && document.activeElement !== wdEl) wdEl.value = String(state.rules.wd);
  if (satEl && document.activeElement !== satEl) satEl.value = String(state.rules.sat);
}

function openMobileLogoPicker(): void {
  if (!currentUser || !currentUser.emailVerified) {
    showToast('Conecta tu cuenta Google Admin para cambiar el logo en vivo', 'info');
    void triggerGoogleSignIn();
    return;
  }
  if (!isCloudAdmin) {
    showToast('Solo el Administrador puede actualizar el logo en Firestore', 'err');
    return;
  }
  const picker = $<HTMLInputElement>('mobLogoPicker');
  if (picker) {
    picker.value = '';
    picker.click();
  }
}

function renderSectorDropdowns(): void {
  const sectors = getAllSectors();
  const dl = $('sectorDatalist');
  if (dl) {
    dl.innerHTML = sectors.map((s) => `<option value="${escapeHtml(s)}"></option>`).join('');
  }

  const expSec = $<HTMLSelectElement>('expSector');
  if (expSec) {
    const prev = expSec.value;
    expSec.innerHTML = sectors.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
    if (prev && sectors.includes(prev)) expSec.value = prev;
  }

  const expFilterSec = $<HTMLSelectElement>('expFilterSector');
  if (expFilterSec) {
    const prev = expFilterSec.value;
    expFilterSec.innerHTML =
      `<option value="ALL">Todos los sectores</option>` +
      sectors.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
    if (prev) expFilterSec.value = prev;
  }

  const extSec = $<HTMLSelectElement>('extSector');
  if (extSec) {
    const prev = extSec.value;
    extSec.innerHTML =
      `<option value="ALL">Todos los sectores</option>` +
      sectors.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
    if (prev) extSec.value = prev;
  }
}

async function addCustomSector(): Promise<void> {
  if (!currentUser || !isCloudAdmin) {
    showToast('Conecta Google Admin para agregar sectores', 'err');
    return;
  }
  const val = await openModal({
    title: 'Agregar Nuevo Sector / Camión',
    body: 'Escribe el nombre del nuevo sector, área o camión (ej. Camión Volvo 02, Estancia Norte).',
    inputLabel: 'Nombre del Sector',
    inputPlaceholder: 'Ej. Camión Scania 01',
    inputMaxLength: SCHEMA_LIMITS.SECTOR_MAX,
    confirmText: 'Agregar Sector',
  });
  if (typeof val !== 'string' || !val.trim()) return;
  const clean = val.trim().slice(0, SCHEMA_LIMITS.SECTOR_MAX);
  const nextSectors = Array.from(new Set([...getAllSectors(), clean])).slice(0, SCHEMA_LIMITS.SECTORS_MAX);
  try {
    await setDoc(doc(db, 'settings', 'company'), {
      companyLogo: state.companyLogo || '',
      wd: state.rules.wd,
      sat: state.rules.sat,
      sectors: nextSectors,
      updatedAt: serverTimestamp(),
    });
    state.sectors = nextSectors;
    renderSectorDropdowns();
    const expSec = $<HTMLSelectElement>('expSector');
    if (expSec) expSec.value = clean;
    showToast(`Sector "${clean}" agregado`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'settings/company');
    showToast('No se pudo guardar el sector', 'err');
  }
}

// === Animated Initial Admin Cover (Smooth Straight Left-to-Right Loop) ===
let currentAdminTab: AdminTab = 'portada';
let coverRafId: number | null = null;
let coverLastTs = 0;
let coverInitialized = false;
let coverX = 0;
const COVER_SPEED_PX_PER_SEC = 105;

function stopCoverAnimation(): void {
  if (coverRafId !== null) {
    window.cancelAnimationFrame(coverRafId);
    coverRafId = null;
  }
  coverLastTs = 0;
}

function applyCoverTransform(): void {
  const titleEl = $('coverMarqueeTitle');
  if (!titleEl) return;
  titleEl.style.transform = `translate3d(${coverX.toFixed(2)}px, -50%, 0)`;
}

function startCoverAnimation(): void {
  const adminPanel = $('adminPanel');
  const tabPortada = $('tab-portada');
  const stage = $('coverStage');
  const titleEl = $('coverMarqueeTitle');
  if (!adminPanel || !tabPortada || !stage || !titleEl) return;
  if (adminPanel.classList.contains('hidden') || tabPortada.classList.contains('hidden')) {
    stopCoverAnimation();
    return;
  }

  if (!coverInitialized) {
    const titleW = titleEl.offsetWidth || 320;
    coverX = -titleW;
    coverInitialized = true;
  }
  applyCoverTransform();

  if (coverRafId !== null) return;
  coverLastTs = 0;

  const step = (ts: number) => {
    const adm = $('adminPanel');
    const port = $('tab-portada');
    const stg = $('coverStage');
    const ttl = $('coverMarqueeTitle');
    if (!adm || !port || !stg || !ttl || adm.classList.contains('hidden') || port.classList.contains('hidden')) {
      stopCoverAnimation();
      return;
    }

    if (coverLastTs === 0) coverLastTs = ts;
    const dt = Math.min(0.05, Math.max(0, (ts - coverLastTs) / 1000));
    coverLastTs = ts;

    const stageW = stg.clientWidth;
    const titleW = ttl.offsetWidth || 320;

    coverX += COVER_SPEED_PX_PER_SEC * dt;
    if (coverX > stageW) {
      coverX = -titleW;
    }

    ttl.style.transform = `translate3d(${coverX.toFixed(2)}px, -50%, 0)`;
    coverRafId = window.requestAnimationFrame(step);
  };

  coverRafId = window.requestAnimationFrame(step);
}

window.addEventListener('resize', () => {
  if (currentAdminTab === 'portada') applyCoverTransform();
});

// === Layout & Admin Navigation ===
function setLayout(mode: LayoutMode): void {
  const ws = $('ws');
  const adminLock = $('adminLock');
  const adminPanel = $('adminPanel');
  const mobCol = $('mobCol');

  document.body.classList.toggle('mob-only', mode === 'mobile');
  localStorage.setItem(LAYOUT_KEY, mode);

  const bAdm = $('btnModeAdmin');
  const bBoth = $('btnModeBoth');
  const bMob = $('btnModeMobile');
  if (bAdm) bAdm.className = mode === 'admin' ? 'btn btn-pri' : 'btn btn-out';
  if (bBoth) bBoth.className = mode === 'both' ? 'btn btn-pri' : 'btn btn-out';
  if (bMob) bMob.className = mode === 'mobile' ? 'btn btn-pri' : 'btn btn-out';

  if (!ws || !adminLock || !adminPanel || !mobCol) return;
  const isAdmOpen = localStorage.getItem(ADM_KEY) === '1';

  if (mode === 'admin') {
    ws.style.gridTemplateColumns = 'minmax(0, 1fr)';
    mobCol.classList.add('hidden');
    adminLock.classList.toggle('hidden', isAdmOpen);
    adminPanel.classList.toggle('hidden', !isAdmOpen);
  } else if (mode === 'both') {
    ws.style.gridTemplateColumns = 'minmax(0, 1fr) 390px';
    mobCol.classList.remove('hidden');
    adminLock.classList.toggle('hidden', isAdmOpen);
    adminPanel.classList.toggle('hidden', !isAdmOpen);
  } else {
    ws.style.gridTemplateColumns = '1fr';
    mobCol.classList.remove('hidden');
  }

  if (isAdmOpen && mode !== 'mobile' && currentAdminTab === 'portada') {
    window.setTimeout(() => startCoverAnimation(), 40);
  } else {
    stopCoverAnimation();
  }

  if (map) window.setTimeout(() => map?.invalidateSize(), 120);
}

function syncAdminLockUI(): void {
  const mode = (localStorage.getItem(LAYOUT_KEY) as LayoutMode) || 'both';
  setLayout(document.body.classList.contains('mob-only') ? 'mobile' : mode);
}

function loginAdmin(event: Event): void {
  event.preventDefault();
  const pass = $<HTMLInputElement>('admPass')?.value.trim() || '';
  if (pass === MASTER_PIN || pass === ALT_ADMIN_PIN) {
    localStorage.setItem(ADM_KEY, '1');
    const passInput = $<HTMLInputElement>('admPass');
    if (passInput) passInput.value = '';
    syncAdminLockUI();
    openTab('portada');
    renderAll();
    showToast(currentUser ? 'Panel Admin desbloqueado' : 'Admin abierto. Conecta Google para sincronizar en vivo.', currentUser ? 'ok' : 'info');
  } else {
    showToast('Clave / PIN de administrador incorrecto', 'err');
  }
}

function logoutAdmin(): void {
  localStorage.removeItem(ADM_KEY);
  stopCoverAnimation();
  syncAdminLockUI();
  showToast('Sesión de administrador bloqueada', 'info');
}

async function unlockAdminPin(): Promise<void> {
  const val = await openModal({
    title: 'Acceso Administrador',
    body: 'Ingresa el PIN maestro para abrir el panel de administración.',
    inputLabel: 'PIN Administrador',
    inputType: 'password',
    inputPlaceholder: '5722677 o 2026',
    inputMaxLength: 10,
    confirmText: 'Desbloquear',
  });
  if (typeof val !== 'string') return;
  if (val === MASTER_PIN || val === ALT_ADMIN_PIN) {
    localStorage.setItem(ADM_KEY, '1');
    setLayout('both');
    openTab('portada');
    renderAll();
    showToast('Modo Administrador activado', 'ok');
  } else {
    showToast('PIN incorrecto', 'err');
  }
}

function openAdminCover(): void {
  if (localStorage.getItem(ADM_KEY) !== '1') return;
  openTab('portada');
}

function openTab(tab: AdminTab): void {
  currentAdminTab = tab;
  document.querySelectorAll<HTMLElement>('.adm-tab').forEach((el) => {
    el.classList.toggle('hidden', el.id !== `tab-${tab}`);
  });
  document.querySelectorAll<HTMLButtonElement>('.side .nav[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });

  if (tab === 'portada') {
    window.setTimeout(() => startCoverAnimation(), 20);
    return;
  }

  stopCoverAnimation();

  if (tab === 'rrhh') {
    if (!pulledSalary.employeeId) {
      resetSalaryViewToZero(true);
    } else {
      recalcSalaryLive();
    }
    const legEmpVal = $<HTMLSelectElement>('legEmp')?.value || '';
    if (legEmpVal && legInitializedEmpId !== legEmpVal) {
      onLegEmpChange();
    } else {
      recalcLegalLive();
    }
    renderExtractos();
    renderExpenses();
  } else if (tab === 'cal') {
    renderCal();
  } else if (tab === 'gps') {
    initGpsMapIfNeeded();
    window.setTimeout(() => {
      map?.invalidateSize();
      void refreshGps(true);
    }, 100);
  } else if (tab === 'rank') {
    renderRanking();
  }
}

function openRrhhSub(sub: RrhhSubTab): void {
  document.querySelectorAll<HTMLElement>('.rrhh-sub').forEach((el) => {
    el.classList.toggle('hidden', el.id !== `rsub-${sub}`);
  });
  document.querySelectorAll<HTMLButtonElement>('.sub-btn[data-rsub]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rsub === sub);
  });
  if (sub === 'pago') recalcSalaryLive();
  else if (sub === 'legal') {
    const legEmpVal = $<HTMLSelectElement>('legEmp')?.value || '';
    if (legEmpVal && legInitializedEmpId !== legEmpVal) {
      onLegEmpChange();
    } else {
      recalcLegalLive();
    }
  }
  else if (sub === 'ext') renderExtractos();
  else if (sub === 'gastos') renderExpenses();
}

// === Admin Tab 1: Hoy ===
function renderHoy(): void {
  const body = $('hoyBody');
  const headRow = $('hoyHeadRow');
  const countEl = $('hoyCount');
  if (!body) return;

  const t = todayStr();
  let present = 0;

  const resolved = state.employees.map((emp) => {
    const todayMk = state.marks[makeMarkDocId(emp.id, t)];
    const hasTodayMark = Boolean(
      todayMk && (todayMk.e1 || todayMk.s2 || todayMk.e3 || todayMk.s4 || (todayMk.extraPunches && todayMk.extraPunches.length))
    );
    const overnight = !hasTodayMark ? findOpenOvernightMark(emp.id, t) : null;
    const mk = overnight ? overnight.mark : todayMk;
    const anchorDate = overnight ? overnight.dateStr : t;
    return { emp, mk, anchorDate, isOvernight: Boolean(overnight) };
  });

  const hasAnyExtra = resolved.some((r) => (r.mk?.extraPunches?.length || 0) > 0);

  if (headRow) {
    const extraTh = hasAnyExtra ? `<th style="color:#b45309">Marcas Adic. (5ª+)</th>` : '';
    headRow.innerHTML = `<th>Empleado</th><th>C.I.</th><th>Sector</th><th>Ent. 1</th><th>Sal. 2</th><th>Ent. 3</th><th>Sal. 4</th>${extraTh}<th>Normales</th><th>Extras</th>`;
  }

  const rows = resolved.map(({ emp, mk, anchorDate, isOvernight }) => {
    const hasAnyPunch = Boolean(
      mk && (mk.e1 || mk.e3 || (mk.extraPunches && mk.extraPunches.some((p) => p.in)))
    );
    if (hasAnyPunch) present++;
    const { normSec, extSec, isWorkingNow, crossedMidnight } = computeDayHours(mk, anchorDate, state.rules, true);
    const liveDot = isWorkingNow ? ' <span style="color:#16a34a;font-weight:800">●</span>' : '';
    const nightBadge = isOvernight
      ? ` <span class="pill-warn" style="font-size:10px;padding:1px 5px">🌙 ${escapeHtml(anchorDate)}</span>`
      : crossedMidnight
        ? ` <span title="Turno nocturno cruzó medianoche" style="font-size:11px">🌙</span>`
        : '';

    const ts = mk?.punchTs || {};
    const extras = Array.isArray(mk?.extraPunches) ? mk.extraPunches : [];
    let extraCellHtml = '';
    if (hasAnyExtra) {
      if (extras.length === 0) {
        extraCellHtml = `<td style="color:#94a3b8">—</td>`;
      } else {
        const chips = extras
          .map((pair, i) => {
            const inTxt = formatTimeWithNextDayTag(pair?.in, pair?.inTs, anchorDate);
            const outTxt = formatTimeWithNextDayTag(pair?.out, pair?.outTs, anchorDate);
            return `<span class="cal-extra-chip"><span class="cal-extra-tag">E${4 + i * 2 + 1}</span>${escapeHtml(inTxt)} → <span class="cal-extra-tag">S${4 + i * 2 + 2}</span>${escapeHtml(outTxt)}</span>`;
          })
          .join('');
        extraCellHtml = `<td><div class="cal-extras-wrap">${chips}</div></td>`;
      }
    }

    return `<tr>
      <td><strong>${escapeHtml(emp.name)}</strong>${liveDot}${nightBadge}</td>
      <td>${escapeHtml(emp.ci)}</td>
      <td>${escapeHtml(emp.sector)}</td>
      <td>${escapeHtml(formatTimeWithNextDayTag(mk?.e1, ts.e1, anchorDate))}</td>
      <td>${escapeHtml(formatTimeWithNextDayTag(mk?.s2, ts.s2, anchorDate))}</td>
      <td>${escapeHtml(formatTimeWithNextDayTag(mk?.e3, ts.e3, anchorDate))}</td>
      <td>${escapeHtml(formatTimeWithNextDayTag(mk?.s4, ts.s4, anchorDate))}</td>
      ${extraCellHtml}
      <td style="white-space:nowrap">${fmtHMS(normSec)}</td>
      <td style="color:#2563eb;font-weight:700;white-space:nowrap">${fmtHMS(extSec)}</td>
    </tr>`;
  });

  if (countEl) countEl.textContent = `${t} • Presentes: ${present} / ${state.employees.length}`;
  body.innerHTML = rows.length
    ? rows.join('')
    : `<tr><td colspan="${hasAnyExtra ? 10 : 9}" style="text-align:center;color:#64748b;padding:18px">Sin funcionarios registrados aún. Crea uno en Empleados o desde el celular.</td></tr>`;
}

// === Admin Tab 3: Empleados (Separado y Desplegable) ===
function toggleRegEmpBox(): void {
  const body = $('regEmpBody');
  const lbl = $('regEmpToggleLbl');
  if (!body || !lbl) return;
  const nowHidden = body.classList.toggle('hidden');
  lbl.textContent = nowHidden ? 'Mostrar formulario ▼' : 'Ocultar formulario ▲';
}

function renderEmployees(): void {
  const body = $('empBody');
  const countBadge = $('empCountBadge');
  const empList = $('empList');
  const calEmp = $<HTMLSelectElement>('calEmp');
  const gpsEmp = $<HTMLSelectElement>('gpsEmp');
  const payEmp = $<HTMLSelectElement>('payEmp');
  const legEmp = $<HTMLSelectElement>('legEmp');

  if (countBadge) countBadge.textContent = `${state.employees.length} registrados`;

  if (body) {
    body.innerHTML = state.employees.length
      ? state.employees
          .map((e) => {
            const rate = e.hourlyRate ?? 15000;
            const ot = e.overtimePct ?? 50;
            const hasIps = Boolean(e.hasIps);
            const ipsAmt = Math.max(0, Number(e.ipsAmount || 0));
            const ipsHtml = hasIps
              ? `<span class="pill-ok">CON IPS</span><div style="font-size:10px;color:#15803d;font-weight:700;margin-top:2px">${fmtGs(ipsAmt)}</div>`
              : `<span class="pill-gray">SIN IPS</span>`;
            const resetBadge = e.pinResetEnabled
              ? ` <span class="pill-warn">Reset activo</span>`
              : '';
            return `<tr>
              <td><strong>${escapeHtml(e.name)}</strong>${resetBadge}${e.email ? `<div style="font-size:10px;color:#64748b">${escapeHtml(e.email)}</div>` : ''}</td>
              <td>${escapeHtml(e.ci)}</td>
              <td>${escapeHtml(e.sector)}</td>
              <td>${ipsHtml}</td>
              <td>${escapeHtml(e.hireDate || '—')}</td>
              <td>${fmtGs(rate)} <span style="color:#2563eb;font-size:11px">(+${ot}%)</span></td>
              <td><code>${escapeHtml(e.pin)}</code></td>
              <td>
                <div style="display:flex;gap:4px;flex-wrap:wrap">
                  <button type="button" class="btn btn-out btn-sm" data-edit-emp="${escapeHtml(e.id)}">Editar</button>
                  <button type="button" class="btn btn-warn btn-sm" data-reset-emp="${escapeHtml(e.id)}">Resetear PIN</button>
                  <button type="button" class="btn btn-err btn-sm" data-del-emp="${escapeHtml(e.id)}">Eliminar</button>
                </div>
              </td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="8" style="text-align:center;color:#64748b;padding:14px">No hay empleados registrados.</td></tr>`;

    body.querySelectorAll<HTMLButtonElement>('[data-edit-emp]').forEach((btn) => {
      btn.onclick = () => btn.dataset.editEmp && openEmpEdit(btn.dataset.editEmp);
    });
    body.querySelectorAll<HTMLButtonElement>('[data-reset-emp]').forEach((btn) => {
      btn.onclick = () => btn.dataset.resetEmp && void resetEmpPinById(btn.dataset.resetEmp);
    });
    body.querySelectorAll<HTMLButtonElement>('[data-del-emp]').forEach((btn) => {
      btn.onclick = () => btn.dataset.delEmp && void deleteEmpById(btn.dataset.delEmp);
    });
  }

  if (empList) {
    empList.innerHTML = state.employees
      .map((e) => `<option value="${escapeHtml(e.ci)}">${escapeHtml(e.name)} (${escapeHtml(e.sector)})</option>`)
      .join('');
  }

  const syncSelect = (sel: HTMLSelectElement | null, includeAll = false) => {
    if (!sel) return;
    const prev = sel.value;
    const opts = state.employees.map(
      (e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)} — ${escapeHtml(e.ci)} (${escapeHtml(e.sector)})</option>`
    );
    sel.innerHTML = includeAll
      ? `<option value="ALL">Todos los funcionarios</option>` + opts.join('')
      : opts.length ? opts.join('') : `<option value="">Sin empleados</option>`;
    if (prev && (prev === 'ALL' || state.employees.some((e) => e.id === prev))) {
      sel.value = prev;
    }
  };

  syncSelect(calEmp, false);
  syncSelect(gpsEmp, true);
  syncSelect(payEmp, false);
  syncSelect(legEmp, false);
  syncSelect($<HTMLSelectElement>('addHrEmp'), false);
  syncPayHistEmpDropdown();
}

function onNewEmpIpsToggle(): void {
  const hasIps = $<HTMLSelectElement>('newEmpHasIps')?.value === '1';
  const amtEl = $<HTMLInputElement>('newEmpIpsAmt');
  if (!amtEl) return;
  if (!hasIps) {
    amtEl.value = '0';
  } else if (!Number(amtEl.value)) {
    amtEl.value = String(DEFAULT_IPS_GS);
  }
}

function onEdEmpIpsToggle(): void {
  const hasIps = $<HTMLSelectElement>('edHasIps')?.value === '1';
  const amtEl = $<HTMLInputElement>('edIpsAmt');
  if (!amtEl) return;
  if (!hasIps) {
    amtEl.value = '0';
  } else if (!Number(amtEl.value)) {
    amtEl.value = String(DEFAULT_IPS_GS);
  }
}

async function saveNewEmployee(): Promise<void> {
  if (!currentUser || !currentUser.emailVerified) {
    showToast('Conecta tu cuenta Google primero para guardar en Firestore', 'err');
    return;
  }
  const name = ($<HTMLInputElement>('newEmpName')?.value || '').trim().slice(0, SCHEMA_LIMITS.NAME_MAX);
  const ci = ($<HTMLInputElement>('newEmpCi')?.value || '').trim().slice(0, SCHEMA_LIMITS.CI_MAX);
  const sector = (($<HTMLInputElement>('newEmpSec')?.value || '').trim() || 'Ganado').slice(0, SCHEMA_LIMITS.SECTOR_MAX);
  const pin = ($<HTMLInputElement>('newEmpPin')?.value || '').trim();
  const hireDate = ($<HTMLInputElement>('newEmpHireDate')?.value || todayStr()).trim();
  const hourlyRate = Math.max(0, Number($<HTMLInputElement>('newEmpRate')?.value) || 15000);
  const overtimePct = Math.min(500, Math.max(0, Number($<HTMLInputElement>('newEmpOtPct')?.value) || 50));
  const hasIps = $<HTMLSelectElement>('newEmpHasIps')?.value === '1';
  const ipsAmount = hasIps ? Math.min(100000000, Math.max(0, Math.round(Number($<HTMLInputElement>('newEmpIpsAmt')?.value) || 0))) : 0;
  const email = ($<HTMLInputElement>('newEmpEmail')?.value || '').trim().toLowerCase().slice(0, SCHEMA_LIMITS.EMAIL_MAX);

  if (!name || !ci) {
    showToast('Completa Nombre y C.I.', 'err');
    return;
  }
  if (!SCHEMA_LIMITS.PIN_PATTERN.test(pin)) {
    showToast('El PIN debe tener exactamente 4 dígitos numéricos', 'err');
    return;
  }
  if (state.employees.some((e) => normalizeCi(e.ci) === normalizeCi(ci))) {
    showToast('Ya existe un funcionario con esa C.I.', 'err');
    return;
  }

  const empId = generateEmployeeId(ci);
  const payload = {
    name,
    ci,
    ciNormalized: normalizeCi(ci),
    sector,
    pin,
    hireDate: SCHEMA_LIMITS.DATE_PATTERN.test(hireDate) ? hireDate : todayStr(),
    hourlyRate,
    overtimePct,
    hasIps,
    ipsAmount,
    lastClosedDate: '',
    carryOverBalance: 0,
    pinResetEnabled: false,
    ownerUid: currentUser.uid,
    email: isCloudAdmin ? email : currentUser.email || '',
    active: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, 'employees', empId), payload);
    const clearIds = ['newEmpName', 'newEmpCi', 'newEmpEmail'];
    clearIds.forEach((id) => {
      const el = $<HTMLInputElement>(id);
      if (el) el.value = '';
    });
    const hasIpsSel = $<HTMLSelectElement>('newEmpHasIps');
    const ipsAmtEl = $<HTMLInputElement>('newEmpIpsAmt');
    if (hasIpsSel) hasIpsSel.value = '0';
    if (ipsAmtEl) ipsAmtEl.value = '0';
    showToast(`Funcionario ${name} registrado en Firestore`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `employees/${empId}`);
    showToast('Error al guardar funcionario (verifica permisos de Admin)', 'err');
  }
}

function openEmpEdit(id: string): void {
  const emp = state.employees.find((e) => e.id === id);
  if (!emp) return;
  editId = id;
  $('empEditBox')?.classList.remove('hidden');
  const setVal = (elId: string, val: string) => {
    const el = $<HTMLInputElement>(elId);
    if (el) el.value = val;
  };
  setVal('edName', emp.name);
  setVal('edCi', emp.ci);
  setVal('edSec', emp.sector);
  setVal('edPin', emp.pin);
  setVal('edHireDate', emp.hireDate || todayStr());
  setVal('edRate', String(emp.hourlyRate ?? 15000));
  setVal('edOtPct', String(emp.overtimePct ?? 50));
  const edHasIps = $<HTMLSelectElement>('edHasIps');
  if (edHasIps) edHasIps.value = emp.hasIps ? '1' : '0';
  setVal('edIpsAmt', String(emp.hasIps ? emp.ipsAmount ?? 0 : 0));
  setVal('edEmail', emp.email || '');
}

function closeEmpEdit(): void {
  editId = null;
  $('empEditBox')?.classList.add('hidden');
}

async function applyEmpEdit(): Promise<void> {
  if (!editId || !currentUser) return;
  const name = ($<HTMLInputElement>('edName')?.value || '').trim().slice(0, SCHEMA_LIMITS.NAME_MAX);
  const ci = ($<HTMLInputElement>('edCi')?.value || '').trim().slice(0, SCHEMA_LIMITS.CI_MAX);
  const sector = ($<HTMLInputElement>('edSec')?.value || '').trim().slice(0, SCHEMA_LIMITS.SECTOR_MAX);
  const pin = ($<HTMLInputElement>('edPin')?.value || '').trim();
  const hireDate = ($<HTMLInputElement>('edHireDate')?.value || '').trim();
  const hourlyRate = Math.max(0, Number($<HTMLInputElement>('edRate')?.value) || 0);
  const overtimePct = Math.min(500, Math.max(0, Number($<HTMLInputElement>('edOtPct')?.value) || 50));
  const hasIps = $<HTMLSelectElement>('edHasIps')?.value === '1';
  const ipsAmount = hasIps ? Math.min(100000000, Math.max(0, Math.round(Number($<HTMLInputElement>('edIpsAmt')?.value) || 0))) : 0;
  const email = ($<HTMLInputElement>('edEmail')?.value || '').trim().toLowerCase().slice(0, SCHEMA_LIMITS.EMAIL_MAX);

  if (!name || !ci || !sector || !SCHEMA_LIMITS.PIN_PATTERN.test(pin)) {
    showToast('Revisa Nombre, C.I., Sector y PIN (4 dígitos)', 'err');
    return;
  }

  try {
    const patch: Record<string, unknown> = isCloudAdmin
      ? {
          name,
          ci,
          ciNormalized: normalizeCi(ci),
          sector,
          pin,
          hireDate: SCHEMA_LIMITS.DATE_PATTERN.test(hireDate) ? hireDate : '',
          hourlyRate,
          overtimePct,
          hasIps,
          ipsAmount,
          email,
          updatedAt: serverTimestamp(),
        }
      : { name, sector, pin, updatedAt: serverTimestamp() };
    await updateDoc(doc(db, 'employees', editId), patch);
    closeEmpEdit();
    showToast('Cambios guardados en Firestore', 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `employees/${editId}`);
    showToast('No se pudieron guardar los cambios', 'err');
  }
}

async function resetEmpPinById(targetId: string): Promise<void> {
  if (!currentUser || !isCloudAdmin) {
    showToast('Solo el Administrador puede habilitar el reseteo de PIN', 'err');
    return;
  }
  const emp = state.employees.find((e) => e.id === targetId);
  const newPin = await openModal({
    title: `Resetear PIN — ${emp?.name || 'Empleado'}`,
    body: 'Ingresa un PIN temporal de 4 dígitos. Además se habilitará la recuperación en la nube por C.I. para que el funcionario pueda crear su propio PIN si cambió de celular.',
    inputLabel: 'PIN temporal (4 dígitos)',
    inputType: 'text',
    inputPlaceholder: '1234',
    defaultValue: '1234',
    inputMaxLength: 4,
    confirmText: 'Resetear y Habilitar Recuperación',
    confirmClass: 'btn-warn',
  });
  if (typeof newPin !== 'string') return;
  if (!SCHEMA_LIMITS.PIN_PATTERN.test(newPin)) {
    showToast('El PIN debe tener exactamente 4 dígitos', 'err');
    return;
  }
  try {
    await updateDoc(doc(db, 'employees', targetId), {
      pin: newPin,
      pinResetEnabled: true,
      ciNormalized: normalizeCi(emp?.ci || ''),
      updatedAt: serverTimestamp(),
    });
    if (editId === targetId) {
      const edPin = $<HTMLInputElement>('edPin');
      if (edPin) edPin.value = newPin;
    }
    showToast(`PIN reseteado a ${newPin} y recuperación en nube habilitada`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `employees/${targetId}`);
    showToast('Error al resetear PIN', 'err');
  }
}

async function resetEmpPin(): Promise<void> {
  if (editId) await resetEmpPinById(editId);
}

async function deleteEmpById(targetId: string): Promise<void> {
  if (!currentUser || !isCloudAdmin) {
    showToast('Solo el Administrador puede eliminar empleados', 'err');
    return;
  }
  const emp = state.employees.find((e) => e.id === targetId);
  const ok = await openModal({
    title: 'Eliminar Empleado',
    body: `¿Seguro que deseas eliminar a ${emp?.name || 'este empleado'} (C.I. ${emp?.ci || '—'}) de la base de datos?`,
    confirmText: 'Sí, Eliminar',
    confirmClass: 'btn-err',
  });
  if (!ok) return;

  try {
    await deleteDoc(doc(db, 'employees', targetId));
    try {
      await deleteDoc(doc(db, 'gpsLive', targetId));
    } catch {
      // optional
    }
    if (localStorage.getItem(MOB_KEY) === targetId) {
      localStorage.removeItem(MOB_KEY);
      stopGpsLoop();
    }
    if (editId === targetId) closeEmpEdit();
    showToast('Empleado eliminado', 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `employees/${targetId}`);
    showToast('Error al eliminar empleado', 'err');
  }
}

async function deleteEmp(): Promise<void> {
  if (editId) await deleteEmpById(editId);
}

// === RRHH SUB 1: PAGO DE SALARIO (LADO A LADO + CIERRE DE PERÍODO) ===
function syncPayIpsFromEmployee(emp: EmployeeDoc | undefined): void {
  const ipsChk = $<HTMLInputElement>('payApplyIps');
  const ipsInput = $<HTMLInputElement>('payIpsInput');
  if (!emp) {
    if (ipsChk) ipsChk.checked = false;
    if (ipsInput) ipsInput.value = '0';
    return;
  }
  const hasIps = Boolean(emp.hasIps);
  const empIpsGs = hasIps ? Math.max(0, Math.round(Number(emp.ipsAmount ?? 0))) : 0;
  if (ipsChk) ipsChk.checked = hasIps;
  if (ipsInput) ipsInput.value = String(empIpsGs);
}

function buildMarkCompactSummary(mk: AttendanceMarkDoc): string {
  const parts: string[] = [];
  if (mk.e1 || mk.s2) parts.push(`${(mk.e1 || '—').slice(0, 5)}–${(mk.s2 || '—').slice(0, 5)}`);
  if (mk.e3 || mk.s4) parts.push(`${(mk.e3 || '—').slice(0, 5)}–${(mk.s4 || '—').slice(0, 5)}`);
  const extras = Array.isArray(mk.extraPunches) ? mk.extraPunches : [];
  extras.forEach((p) => {
    if (p.in || p.out) parts.push(`${(p.in || '—').slice(0, 5)}–${(p.out || '—').slice(0, 5)}`);
  });
  return parts.join(' / ') || '—';
}

function formatDateDMY(iso?: string): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || todayStr();
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function resetSalaryViewToZero(silent = true): void {
  const t = todayStr();
  payPaidManuallyEdited = false;
  pulledSalary = {
    employeeId: '',
    periodStart: t,
    periodEnd: t,
    daysCount: 0,
    normalSec: 0,
    extraSec: 0,
    previousBalance: 0,
    pulledDates: [],
    pulledMarkIds: [],
    dayDetails: [],
  };
  const setVal = (id: string, val: string) => {
    const el = $<HTMLInputElement>(id);
    if (el) el.value = val;
  };
  setVal('payRate', '0');
  setVal('payAdvanceInput', '0');
  setVal('payOtPct', '50');
  setVal('payIpsInput', '0');
  setVal('payPaidInput', '0');
  setVal('payDateInput', t);
  const ipsChk = $<HTMLInputElement>('payApplyIps');
  if (ipsChk) ipsChk.checked = false;
  const rangeInfo = $('payRangeInfo');
  if (rangeInfo) {
    rangeInfo.textContent = 'Selecciona un funcionario y presiona "Estirar Horas desde Último Cierre" para cargar desde Firestore.';
  }
  const periodBadge = $('payPeriodBadge');
  if (periodBadge) {
    periodBadge.textContent = 'En espera (0h)';
    periodBadge.className = 'pill-blue';
  }
  recalcSalaryLive();
  renderCal();
  if (!silent) showToast('Pantalla de Pago de Salario limpia', 'info');
}

function onPayPaidManualInput(): void {
  payPaidManuallyEdited = true;
  recalcSalaryLive();
}

function resetPaidAmountToAuto(): void {
  payPaidManuallyEdited = false;
  recalcSalaryLive();
}

function onPayEmpChange(): void {
  // Never auto-load hours or Firestore data on dropdown change; stay at 0 until user clicks "Estirar Horas desde Último Cierre"
  resetSalaryViewToZero(true);
}

function onPayApplyIpsToggle(): void {
  const checked = Boolean($<HTMLInputElement>('payApplyIps')?.checked);
  const ipsInput = $<HTMLInputElement>('payIpsInput');
  if (!ipsInput) {
    recalcSalaryLive();
    return;
  }
  if (!checked) {
    ipsInput.value = '0';
  } else {
    const empId = $<HTMLSelectElement>('payEmp')?.value || '';
    const emp = state.employees.find((e) => e.id === empId);
    const savedAmt = Math.max(0, Math.round(Number(emp?.ipsAmount ?? 0)));
    if (savedAmt > 0) {
      ipsInput.value = String(savedAmt);
    } else {
      // If employee has no fixed Gs. amount yet, suggest 9% of current worked subtotal (or default IPS)
      const hourlyRate = Math.max(0, Number($<HTMLInputElement>('payRate')?.value) || 0);
      const overtimePct = Math.min(500, Math.max(0, Number($<HTMLInputElement>('payOtPct')?.value) || 0));
      const extraUnitRate = hourlyRate * (1 + overtimePct / 100);
      const sub =
        Math.round((pulledSalary.normalSec / 3600) * hourlyRate) +
        Math.round((pulledSalary.extraSec / 3600) * extraUnitRate);
      ipsInput.value = String(sub > 0 ? Math.round(sub * 0.09) : DEFAULT_IPS_GS);
    }
  }
  recalcSalaryLive();
}

function onPayIpsManualInput(): void {
  const val = Math.max(0, Math.round(Number($<HTMLInputElement>('payIpsInput')?.value) || 0));
  const ipsChk = $<HTMLInputElement>('payApplyIps');
  if (ipsChk) ipsChk.checked = val > 0;
  recalcSalaryLive();
}

function clearSalaryForm(): void {
  resetSalaryViewToZero(false);
}

async function pullHoursSinceLastClose(silent = false): Promise<void> {
  const empId = $<HTMLSelectElement>('payEmp')?.value || '';
  const emp = state.employees.find((e) => e.id === empId);
  if (!emp) {
    if (!silent) showToast('Selecciona un funcionario primero', 'err');
    return;
  }

  // Execute fresh Firestore read on demand when user presses "Estirar Horas desde Último Cierre"
  if (currentUser && currentUser.emailVerified) {
    try {
      const snap = await getDocs(query(collection(db, 'marks'), where('employeeId', '==', emp.id)));
      snap.docs.forEach((d) => {
        state.marks[d.id] = { id: d.id, ...(d.data() as Omit<AttendanceMarkDoc, 'id'>) };
      });
      saveLocalCache();
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `marks(employeeId=${emp.id})`);
    }
  }

  const rateEl = $<HTMLInputElement>('payRate');
  const otEl = $<HTMLInputElement>('payOtPct');
  if (rateEl) rateEl.value = String(emp.hourlyRate ?? 15000);
  if (otEl) otEl.value = String(emp.overtimePct ?? 50);

  const lastClosed = emp.lastClosedDate || '';
  const today = todayStr();
  const yesterday = shiftDateStr(today, -1);

  // Gather all marks strictly after lastClosedDate up to today
  const openMarks = Object.values(state.marks)
    .filter((m) => m.employeeId === emp.id && (!lastClosed || m.date > lastClosed) && m.date <= today)
    .sort((a, b) => a.date.localeCompare(b.date));

  let normalSec = 0;
  let extraSec = 0;
  let daysCount = 0;
  const pulledDates: string[] = [];
  const pulledMarkIds: string[] = [];
  const dayDetails: PayrollDayDetail[] = [];

  for (const mk of openMarks) {
    const hasAnyPunch = Boolean(
      mk.e1 || mk.s2 || mk.e3 || mk.s4 || (mk.extraPunches && mk.extraPunches.length > 0)
    );
    const { workedSec, normSec, extSec } = computeDayHours(
      mk,
      mk.date,
      state.rules,
      mk.date === today || mk.date === yesterday
    );
    if (workedSec > 0 || hasAnyPunch) {
      pulledDates.push(mk.date);
      pulledMarkIds.push(mk.id);
    }
    if (workedSec > 0) {
      daysCount++;
      normalSec += normSec;
      extraSec += extSec;
      dayDetails.push({
        date: mk.date,
        marksSummary: buildMarkCompactSummary(mk),
        normSec,
        extSec,
        normGs: 0,
        extGs: 0,
      });
    }
  }

  const periodStart = openMarks.length
    ? openMarks[0].date
    : lastClosed
      ? shiftDateStr(lastClosed, 1)
      : today;

  // Detect previous balance: stored carryOverBalance (positive = saldo a favor, negative = anticipo en contra)
  const storedCarry = Math.round(Number(emp.carryOverBalance || 0));

  payPaidManuallyEdited = false;
  const payDateEl = $<HTMLInputElement>('payDateInput');
  if (payDateEl && !payDateEl.value) payDateEl.value = today;

  pulledSalary = {
    employeeId: emp.id,
    periodStart,
    periodEnd: today,
    daysCount,
    normalSec,
    extraSec,
    previousBalance: storedCarry,
    pulledDates,
    pulledMarkIds,
    dayDetails,
  };

  // Auto-pull employee's IPS status & Gs. amount (CON IPS -> emp.ipsAmount; SIN IPS -> 0)
  syncPayIpsFromEmployee(emp);

  const rangeInfo = $('payRangeInfo');
  const periodBadge = $('payPeriodBadge');
  if (rangeInfo) {
    rangeInfo.textContent = lastClosed
      ? `Desde último cierre (${lastClosed}) → ${periodStart} al ${today} • ${daysCount} día(s) con marcaciones`
      : `Sin cierres previos → ${periodStart} al ${today} • ${daysCount} día(s) con marcaciones`;
  }
  if (periodBadge) {
    periodBadge.textContent = daysCount > 0 ? `Planilla Activa (${daysCount} días)` : 'Al día / 0h pendientes';
    periodBadge.className = daysCount > 0 ? 'pill-warn' : 'pill-ok';
  }

  recalcSalaryLive();
  renderCal();
  if (!silent) {
    const ipsMsg = emp.hasIps ? ` • IPS: ${fmtGs(emp.ipsAmount ?? 0)}` : ' • SIN IPS';
    showToast(
      `Horas extraídas: ${fmtHoursDec(normalSec)} norm. + ${fmtHoursDec(extraSec)} extras${ipsMsg} • Calendario en 0h`,
      'ok'
    );
  }
}

function getCurrentSalaryCalc() {
  const empId = $<HTMLSelectElement>('payEmp')?.value || '';
  const emp = state.employees.find((e) => e.id === empId) || null;
  const hourlyRate = Math.max(0, Number($<HTMLInputElement>('payRate')?.value) || 0);
  const advanceAmount = Math.max(0, Math.round(Number($<HTMLInputElement>('payAdvanceInput')?.value) || 0));
  const overtimePct = Math.min(500, Math.max(0, Number($<HTMLInputElement>('payOtPct')?.value) || 0));
  const ipsInputVal = Math.max(0, Math.round(Number($<HTMLInputElement>('payIpsInput')?.value) || 0));
  const applyIps = Boolean($<HTMLInputElement>('payApplyIps')?.checked) && ipsInputVal > 0;
  const rawPayDate = ($<HTMLInputElement>('payDateInput')?.value || '').trim();
  const paidDate = SCHEMA_LIMITS.DATE_PATTERN.test(rawPayDate) ? rawPayDate : todayStr();

  const ctx =
    pulledSalary.employeeId && pulledSalary.employeeId === empId
      ? pulledSalary
      : {
          employeeId: empId,
          periodStart: todayStr(),
          periodEnd: todayStr(),
          daysCount: 0,
          normalSec: 0,
          extraSec: 0,
          previousBalance: pulledSalary.employeeId === '' ? 0 : Math.round(Number(emp?.carryOverBalance || 0)),
          pulledDates: [],
          pulledMarkIds: [],
          dayDetails: [],
        };

  const extraUnitRate = hourlyRate * (1 + overtimePct / 100);
  const normalSubtotal = Math.round((ctx.normalSec / 3600) * hourlyRate);
  const extraSubtotal = Math.round((ctx.extraSec / 3600) * extraUnitRate);
  const totalEarnedHours = normalSubtotal + extraSubtotal;
  const gross = totalEarnedHours + ctx.previousBalance;
  const ipsDeduction = applyIps ? ipsInputVal : 0;
  const netTotal = gross - ipsDeduction - advanceAmount;

  const autoPaidAmount = Math.max(0, netTotal);
  const paidInputEl = $<HTMLInputElement>('payPaidInput');
  const paidAmount = payPaidManuallyEdited
    ? Math.max(0, Math.round(Number(paidInputEl?.value) || 0))
    : autoPaidAmount;
  const remainingBalance = netTotal - paidAmount;

  const computedDayDetails: PayrollDayDetail[] = (ctx.dayDetails || []).slice(0, 120).map((d) => ({
    date: d.date,
    marksSummary: d.marksSummary,
    normSec: d.normSec,
    extSec: d.extSec,
    normGs: Math.round((d.normSec / 3600) * hourlyRate),
    extGs: Math.round((d.extSec / 3600) * extraUnitRate),
  }));

  return {
    emp,
    ...ctx,
    dayDetails: computedDayDetails,
    hourlyRate,
    advanceAmount,
    overtimePct,
    extraUnitRate,
    normalSubtotal,
    extraSubtotal,
    totalEarnedHours,
    ipsDeduction,
    applyIps,
    netTotal,
    paidDate,
    paidAmount,
    autoPaidAmount,
    remainingBalance,
  };
}

function recalcSalaryLive(): void {
  const c = getCurrentSalaryCalc();
  const setTxt = (id: string, val: string) => {
    const el = $(id);
    if (el) el.textContent = val;
  };
  const paidInputEl = $<HTMLInputElement>('payPaidInput');
  if (paidInputEl && !payPaidManuallyEdited) {
    paidInputEl.value = String(c.autoPaidAmount);
  }
  const payDateEl = $<HTMLInputElement>('payDateInput');
  if (payDateEl && !payDateEl.value) {
    payDateEl.value = c.paidDate;
  }

  setTxt('payOtPctLbl', String(c.overtimePct));
  setTxt('payNormHrs', `${fmtHMS(c.normalSec)} (${fmtHoursDec(c.normalSec)})`);
  setTxt('payNormUnit', fmtGs(c.hourlyRate));
  setTxt('payNormSub', fmtGs(c.normalSubtotal));
  setTxt('payExtHrs', `${fmtHMS(c.extraSec)} (${fmtHoursDec(c.extraSec)})`);
  setTxt('payExtUnit', fmtGs(c.extraUnitRate));
  setTxt('payExtSub', fmtGs(c.extraSubtotal));

  const prevBalEl = $('payPrevBal');
  const prevBalBadge = $('payPrevBalBadge');
  if (prevBalEl) {
    prevBalEl.textContent = c.previousBalance > 0 ? `+ ${fmtGs(c.previousBalance)}` : fmtGs(c.previousBalance);
    prevBalEl.style.color = c.previousBalance > 0 ? '#16a34a' : c.previousBalance < 0 ? '#dc2626' : '#0f172a';
  }
  if (prevBalBadge) {
    if (c.previousBalance > 0) {
      prevBalBadge.className = 'pill-ok';
      prevBalBadge.textContent = 'A favor';
    } else if (c.previousBalance < 0) {
      prevBalBadge.className = 'pill-warn';
      prevBalBadge.textContent = 'Anticipo / En contra';
    } else {
      prevBalBadge.className = 'pill-gray';
      prevBalBadge.textContent = 'Sin saldo';
    }
  }

  const advValEl = $('payAdvVal');
  const advBadge = $('payAdvBadge');
  if (advValEl) {
    advValEl.textContent = c.advanceAmount > 0 ? `- ${fmtGs(c.advanceAmount)}` : '0 Gs.';
  }
  if (advBadge) {
    if (c.advanceAmount > 0) {
      advBadge.className = 'pill-warn';
      advBadge.textContent = 'Descontado';
    } else {
      advBadge.className = 'pill-gray';
      advBadge.textContent = 'Sin anticipo';
    }
  }

  setTxt('payIpsVal', c.ipsDeduction > 0 ? `- ${fmtGs(c.ipsDeduction)}` : '0 Gs.');
  const netEl = $('payNetTotal');
  if (netEl) {
    netEl.textContent = fmtGs(c.netTotal);
    netEl.style.color = c.netTotal < 0 ? '#f87171' : '#4ade80';
  }

  const remBadge = $('payRemBalBadge');
  const remLabel = $('payRemBalLabel');
  const remVal = $('payRemBalVal');
  const remHint = $('payRemBalHint');
  if (c.remainingBalance > 0) {
    if (remBadge) {
      remBadge.className = 'pill-ok';
      remBadge.textContent = `🟢 Saldo a Favor: +${fmtGs(c.remainingBalance)}`;
    }
    if (remLabel) remLabel.textContent = 'Saldo a Favor del Empleado';
    if (remVal) {
      remVal.textContent = `+ ${fmtGs(c.remainingBalance)}`;
      remVal.style.color = '#16a34a';
    }
    if (remHint) {
      remHint.textContent = `Pagado en fecha ${formatDateDMY(c.paidDate)}: ${fmtGs(c.paidAmount)}. Quedan +${fmtGs(c.remainingBalance)} a favor del funcionario para el próximo pago.`;
    }
  } else if (c.remainingBalance < 0) {
    if (remBadge) {
      remBadge.className = 'pill-warn';
      remBadge.textContent = `🔴 Anticipo / En Contra: ${fmtGs(c.remainingBalance)}`;
    }
    if (remLabel) remLabel.textContent = 'Saldo en Contra (Anticipo)';
    if (remVal) {
      remVal.textContent = fmtGs(c.remainingBalance);
      remVal.style.color = '#dc2626';
    }
    if (remHint) {
      remHint.textContent = `Pagado en fecha ${formatDateDMY(c.paidDate)}: ${fmtGs(c.paidAmount)}. Lleva anticipo de ${fmtGs(Math.abs(c.remainingBalance))} que se descontará automáticamente en el próximo pago.`;
    }
  } else {
    if (remBadge) {
      remBadge.className = 'pill-blue';
      remBadge.textContent = '✅ Saldado (0 Gs.)';
    }
    if (remLabel) remLabel.textContent = 'Saldo Resultante';
    if (remVal) {
      remVal.textContent = '0 Gs.';
      remVal.style.color = '#0f172a';
    }
    if (remHint) {
      remHint.textContent = `Se precarga automáticamente el total neto (${fmtGs(c.autoPaidAmount)}). Si lleva solo una parte o un anticipo, edita el monto arriba.`;
    }
  }

  const ipsBadge = $('payIpsBadge');
  if (ipsBadge) {
    const isCon = Boolean(c.emp?.hasIps) || c.ipsDeduction > 0;
    ipsBadge.textContent = isCon ? 'CON IPS' : 'SIN IPS';
    ipsBadge.className = isCon ? 'pill-ok' : 'pill-gray';
  }

  const receipt = buildSalaryReceiptDoc();
  const wa = buildWhatsappUrls(receipt.plainTextSummary);
  const waSup = $<HTMLAnchorElement>('payWaSupport');
  const waAny = $<HTMLAnchorElement>('payWaAny');
  if (waSup) waSup.href = wa.supportUrl;
  if (waAny) waAny.href = wa.anyContactUrl;
}

async function liquidateAndClosePeriod(): Promise<void> {
  if (localStorage.getItem(ADM_KEY) !== '1') {
    showToast('Desbloquea el Panel Administrador primero', 'err');
    return;
  }
  const c = getCurrentSalaryCalc();
  if (!c.emp) {
    showToast('Selecciona un funcionario', 'err');
    return;
  }
  const balanceDesc =
    c.remainingBalance > 0
      ? `Saldo a favor del funcionario: +${fmtGs(c.remainingBalance)}`
      : c.remainingBalance < 0
        ? `Saldo en contra (anticipo): ${fmtGs(c.remainingBalance)}`
        : 'Saldo final: 0 Gs. (Saldado)';

  const advLine = c.advanceAmount > 0 ? `\nAnticipo manual descontado: -${fmtGs(c.advanceAmount)}` : '';
  const ok = await openModal({
    title: `Pagar en Fecha — ${c.emp.name}`,
    body: `Total Ganado en Horas: ${fmtGs(c.totalEarnedHours)} (${c.periodStart} al ${c.periodEnd})${advLine}\nTotal Neto a Cobrar: ${fmtGs(c.netTotal)}\nPagado en fecha ${formatDateDMY(c.paidDate)}: ${fmtGs(c.paidAmount)}\n${balanceDesc}\n\nAl confirmar se abrirá la Hoja de Pago lista para imprimir y el Calendario quedará en 00h 00m 00s hasta una nueva marcación.`,
    confirmText: '💵 Confirmar Pago y Ver Hoja',
    confirmClass: 'btn-ok',
  });
  if (!ok) return;

  const payrollId = generateDocId('pay');
  const advSummaryPart = c.advanceAmount > 0 ? ` Anticipo: -${fmtGs(c.advanceAmount)}.` : '';
  const summaryText = `Pago ${formatDateDMY(c.paidDate)} (${c.periodStart} al ${c.periodEnd}, ${c.daysCount}d). Norm: ${fmtHoursDec(c.normalSec)} (${fmtGs(c.normalSubtotal)}). Ext: ${fmtHoursDec(c.extraSec)} (${fmtGs(c.extraSubtotal)}).${advSummaryPart} Pagado: ${fmtGs(c.paidAmount)}. ${balanceDesc}.`.slice(
    0,
    SCHEMA_LIMITS.SUMMARY_MAX
  );
  const today = todayStr();
  const prevClosed = c.emp.lastClosedDate || '';
  const nextLastClosed = c.periodEnd >= today ? shiftDateStr(today, -1) : c.periodEnd;

  const marksToClear = new Set<string>(c.pulledMarkIds || []);
  for (const mk of Object.values(state.marks)) {
    if (mk.employeeId === c.emp.id && (!prevClosed || mk.date > prevClosed) && mk.date <= c.periodEnd) {
      marksToClear.add(mk.id);
    }
  }

  const canWriteCloud = await hasActiveCloudAdminSilently();
  const ownerUid = c.emp.ownerUid || currentUser?.uid || 'admin_local';

  const payrollRecord: PayrollLiquidationDoc = {
    id: payrollId,
    type: 'salary',
    employeeId: c.emp.id,
    ownerUid,
    empName: c.emp.name,
    empCi: c.emp.ci,
    sector: c.emp.sector,
    periodStart: c.periodStart,
    periodEnd: c.periodEnd,
    daysCount: c.daysCount,
    normalSec: c.normalSec,
    extraSec: c.extraSec,
    hourlyRate: c.hourlyRate,
    overtimePct: c.overtimePct,
    normalSubtotal: c.normalSubtotal,
    extraSubtotal: c.extraSubtotal,
    previousBalance: c.previousBalance,
    advanceAmount: c.advanceAmount,
    ipsDeduction: c.ipsDeduction,
    netTotal: c.netTotal,
    ipsApplied: c.applyIps,
    paidDate: c.paidDate,
    paidAmount: c.paidAmount,
    remainingBalance: c.remainingBalance,
    dayDetails: c.dayDetails,
    summary: summaryText,
    createdAt: new Date().toISOString(),
  };

  // Build the complete Hoja de Pago BEFORE resetting the form so it displays immediately
  const completedSheetDoc = buildSalaryReceiptDocFromPayroll(payrollRecord);
  const slug = (c.emp.name || 'salario').replace(/[^a-zA-Z0-9]+/g, '_');
  const sheetFilename = `Hoja_Pago_${slug}_${c.paidDate}.html`;

  let syncedToCloud = false;
  if (canWriteCloud && currentUser) {
    try {
      await setDoc(doc(db, 'payrolls', payrollId), {
        type: 'salary',
        employeeId: c.emp.id,
        ownerUid,
        empName: c.emp.name,
        empCi: c.emp.ci,
        sector: c.emp.sector,
        periodStart: c.periodStart,
        periodEnd: c.periodEnd,
        daysCount: c.daysCount,
        normalSec: c.normalSec,
        extraSec: c.extraSec,
        hourlyRate: c.hourlyRate,
        overtimePct: c.overtimePct,
        normalSubtotal: c.normalSubtotal,
        extraSubtotal: c.extraSubtotal,
        previousBalance: c.previousBalance,
        advanceAmount: c.advanceAmount,
        ipsDeduction: c.ipsDeduction,
        netTotal: c.netTotal,
        ipsApplied: c.applyIps,
        paidDate: c.paidDate,
        paidAmount: c.paidAmount,
        remainingBalance: c.remainingBalance,
        dayDetails: c.dayDetails.slice(0, 120),
        summary: summaryText,
        createdAt: serverTimestamp(),
      });

      for (const markId of marksToClear) {
        try {
          await deleteDoc(doc(db, 'marks', markId));
        } catch (delErr) {
          handleFirestoreError(delErr, OperationType.DELETE, `marks/${markId}`);
        }
      }

      await updateDoc(doc(db, 'employees', c.emp.id), {
        lastClosedDate: nextLastClosed,
        carryOverBalance: c.remainingBalance,
        hourlyRate: c.hourlyRate,
        overtimePct: c.overtimePct,
        updatedAt: serverTimestamp(),
      });
      syncedToCloud = true;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `payrolls/${payrollId}`);
    }
  }

  if (!syncedToCloud) {
    const pending = loadPendingAdminSync();
    pending.payrolls.unshift(payrollRecord);
    const clearedSet = new Set(pending.clearedMarkIds);
    for (const markId of marksToClear) {
      clearedSet.add(markId);
      const localMk = state.marks[markId];
      if (currentUser && currentUser.emailVerified && localMk && localMk.ownerUid === currentUser.uid) {
        try {
          await updateDoc(doc(db, 'marks', markId), {
            e1: '',
            s2: '',
            e3: '',
            s4: '',
            punchTs: {},
            extraPunches: [],
            updatedAt: serverTimestamp(),
          });
        } catch {
          // Will be deleted automatically when Cloud Admin syncs
        }
      }
    }
    pending.clearedMarkIds = Array.from(clearedSet);
    pending.employeePatches[c.emp.id] = {
      lastClosedDate: nextLastClosed,
      carryOverBalance: c.remainingBalance,
      hourlyRate: c.hourlyRate,
      overtimePct: c.overtimePct,
    };
    savePendingAdminSync(pending);
  }

  for (const markId of marksToClear) {
    delete state.marks[markId];
  }

  state.payrolls = [payrollRecord, ...state.payrolls.filter((p) => p.id !== payrollId)].sort((a, b) =>
    (b.paidDate || b.periodEnd).localeCompare(a.paidDate || a.periodEnd)
  );

  const empIdx = state.employees.findIndex((e) => e.id === c.emp?.id);
  if (empIdx >= 0) {
    state.employees[empIdx] = {
      ...state.employees[empIdx],
      lastClosedDate: nextLastClosed,
      carryOverBalance: c.remainingBalance,
      hourlyRate: c.hourlyRate,
      overtimePct: c.overtimePct,
    };
  }

  saveLocalCache();
  resetSalaryViewToZero(true);
  renderPayrollHistory();
  syncGlobalMarksDependents();
  showToast('✓ Pago registrado, Calendario en 00h 00m 00s y Hoja de Pago generada.', 'ok');
  openPaySheetModal(completedSheetDoc, sheetFilename, `📄 Hoja de Pago — ${payrollRecord.empName}`);
}

function buildSalaryReceiptDocFromPayroll(p: PayrollLiquidationDoc): ReceiptDocument {
  const empName = p.empName || 'Funcionario';
  const empCi = p.empCi || '—';
  const sector = p.sector || '—';
  const extraUnitRate = p.hourlyRate * (1 + (p.overtimePct || 0) / 100);
  const totalEarnedHours = (p.normalSubtotal || 0) + (p.extraSubtotal || 0);
  const advanceAmount = Math.max(0, Math.round(Number(p.advanceAmount || 0)));
  const paidDate = p.paidDate || p.periodEnd || todayStr();
  const paidAmount = typeof p.paidAmount === 'number' ? p.paidAmount : Math.max(0, p.netTotal);
  const remainingBalance =
    typeof p.remainingBalance === 'number' ? p.remainingBalance : p.netTotal - paidAmount;

  const days = Array.isArray(p.dayDetails) ? p.dayDetails : [];
  const dayTableHtml =
    days.length > 0
      ? `<div style="margin-top:12px">
          <div style="font-size:12px;font-weight:800;color:#0f172a;text-transform:uppercase;margin-bottom:4px">Detalle de Horas Trabajadas y Ganancia por Día (Normal y Extra Separadas)</div>
          <table style="font-size:11px">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Marcaciones</th>
                <th style="text-align:right">Hs. Normales</th>
                <th style="text-align:right">Ganancia Normal</th>
                <th style="text-align:right;color:#1d4ed8">Hs. Extras</th>
                <th style="text-align:right;color:#1d4ed8">Ganancia Extra</th>
                <th style="text-align:right">Total Día</th>
              </tr>
            </thead>
            <tbody>
              ${days
                .map((d) => {
                  const dayTotal = (d.normGs || 0) + (d.extGs || 0);
                  return `<tr>
                    <td style="white-space:nowrap">${escapeHtml(formatDateDMY(d.date))}</td>
                    <td style="font-size:10.5px;color:#475569">${escapeHtml(d.marksSummary || '—')}</td>
                    <td style="text-align:right;white-space:nowrap">${escapeHtml(fmtHMS(d.normSec))}</td>
                    <td style="text-align:right;white-space:nowrap;font-weight:600">${escapeHtml(fmtGs(d.normGs))}</td>
                    <td style="text-align:right;white-space:nowrap;color:#1d4ed8">${escapeHtml(fmtHMS(d.extSec))}</td>
                    <td style="text-align:right;white-space:nowrap;color:#1d4ed8;font-weight:600">${escapeHtml(fmtGs(d.extGs))}</td>
                    <td style="text-align:right;white-space:nowrap;font-weight:800">${escapeHtml(fmtGs(dayTotal))}</td>
                  </tr>`;
                })
                .join('')}
              <tr style="background:#f1f5f9;font-weight:800">
                <td colspan="2">TOTAL HORAS Y GANANCIA (${days.length} día${days.length === 1 ? '' : 's'})</td>
                <td style="text-align:right;white-space:nowrap">${escapeHtml(fmtHMS(p.normalSec))}</td>
                <td style="text-align:right;white-space:nowrap">${escapeHtml(fmtGs(p.normalSubtotal))}</td>
                <td style="text-align:right;white-space:nowrap;color:#1d4ed8">${escapeHtml(fmtHMS(p.extraSec))}</td>
                <td style="text-align:right;white-space:nowrap;color:#1d4ed8">${escapeHtml(fmtGs(p.extraSubtotal))}</td>
                <td style="text-align:right;white-space:nowrap">${escapeHtml(fmtGs(totalEarnedHours))}</td>
              </tr>
            </tbody>
          </table>
        </div>`
      : '';

  const prevLabel =
    p.previousBalance > 0
      ? 'Saldo Anterior a Favor (+)'
      : p.previousBalance < 0
        ? 'Saldo Anterior en Contra / Anticipo (−)'
        : 'Saldo Anterior';

  const balanceRowHtml =
    remainingBalance > 0
      ? `<tr style="background:#dcfce7;color:#166534;font-weight:900">
          <td>SALDO A FAVOR DEL FUNCIONARIO (pendiente para próximo pago)</td>
          <td style="text-align:right">+ ${escapeHtml(fmtGs(remainingBalance))}</td>
        </tr>`
      : remainingBalance < 0
        ? `<tr style="background:#fee2e2;color:#b91c1c;font-weight:900">
            <td>SALDO EN CONTRA / ANTICIPO (a descontar en próximo pago)</td>
            <td style="text-align:right">${escapeHtml(fmtGs(remainingBalance))}</td>
          </tr>`
        : `<tr style="background:#eff6ff;color:#1d4ed8;font-weight:900">
            <td>SALDO FINAL (SALDADO COMPLETAMENTE)</td>
            <td style="text-align:right">0 Gs.</td>
          </tr>`;

  const bodyHtml = `
    <p style="font-size:12px;margin-bottom:8px;line-height:1.5">
      <strong>Funcionario:</strong> ${escapeHtml(empName)} &nbsp;|&nbsp;
      <strong>C.I.:</strong> ${escapeHtml(empCi)} &nbsp;|&nbsp;
      <strong>Sector:</strong> ${escapeHtml(sector)}<br/>
      <strong>Período trabajado:</strong> ${escapeHtml(formatDateDMY(p.periodStart))} al ${escapeHtml(formatDateDMY(p.periodEnd))} (${p.daysCount} día${p.daysCount === 1 ? '' : 's'}) &nbsp;|&nbsp;
      <strong>Pagado en fecha:</strong> ${escapeHtml(formatDateDMY(paidDate))}
    </p>
    ${dayTableHtml}
    <div style="margin-top:14px">
      <div style="font-size:12px;font-weight:800;color:#0f172a;text-transform:uppercase;margin-bottom:4px">Resumen de Ganancia, Anticipo, Pago en Fecha y Saldo</div>
      <table>
        <thead><tr><th>Concepto</th><th style="text-align:right">Importe (Gs.)</th></tr></thead>
        <tbody>
          ${fmtGsRow(`Ganancia Horas Normales: ${fmtHMS(p.normalSec)} (${fmtHoursDec(p.normalSec)}) × ${fmtGs(p.hourlyRate)}/h`, p.normalSubtotal)}
          ${fmtGsRow(`Ganancia Horas Extras (+${p.overtimePct}%): ${fmtHMS(p.extraSec)} (${fmtHoursDec(p.extraSec)}) × ${fmtGs(extraUnitRate)}/h`, p.extraSubtotal)}
          ${fmtGsRow('TOTAL GANADO EN HORAS (Normal + Extra)', totalEarnedHours, true)}
          ${fmtGsRow(prevLabel, p.previousBalance)}
          <tr style="${advanceAmount > 0 ? 'background:#fffbeb;color:#b45309;font-weight:700' : ''}">
            <td>Anticipo Manual Descontado (−)</td>
            <td style="text-align:right;font-weight:700">${advanceAmount > 0 ? `- ${escapeHtml(fmtGs(advanceAmount))}` : '0 Gs.'}</td>
          </tr>
          ${fmtGsRow(p.ipsDeduction > 0 ? 'Descuento IPS (−)' : 'Descuento IPS (SIN IPS)', -p.ipsDeduction)}
          ${fmtGsRow('TOTAL NETO A COBRAR', p.netTotal, true)}
          <tr style="background:#f0fdf4;font-weight:900;font-size:13px">
            <td>💵 PAGADO EN FECHA ${escapeHtml(formatDateDMY(paidDate))}</td>
            <td style="text-align:right;color:#15803d">${escapeHtml(fmtGs(paidAmount))}</td>
          </tr>
          ${balanceRowHtml}
        </tbody>
      </table>
    </div>`;

  const balPlain =
    remainingBalance > 0
      ? `SALDO A FAVOR: +${fmtGs(remainingBalance)}`
      : remainingBalance < 0
        ? `SALDO EN CONTRA (ANTICIPO): ${fmtGs(remainingBalance)}`
        : 'SALDO FINAL: 0 Gs. (Saldado)';

  const plainTextSummary = `CARL PETERS — Hoja de Pago de Salario\nFuncionario: ${empName} (C.I. ${empCi})\nSector: ${sector}\nPeríodo: ${formatDateDMY(p.periodStart)} al ${formatDateDMY(p.periodEnd)} (${p.daysCount}d)\n• Hs. Normales (${fmtHMS(p.normalSec)}): ${fmtGs(p.normalSubtotal)}\n• Hs. Extras +${p.overtimePct}% (${fmtHMS(p.extraSec)}): ${fmtGs(p.extraSubtotal)}\n• Total Ganado en Horas: ${fmtGs(totalEarnedHours)}\n• Saldo Anterior: ${fmtGs(p.previousBalance)}\n• Anticipo Manual: -${fmtGs(advanceAmount)}\n• Descuento IPS: -${fmtGs(p.ipsDeduction)}\n• TOTAL NETO A COBRAR: ${fmtGs(p.netTotal)}\n• PAGADO EN FECHA ${formatDateDMY(paidDate)}: ${fmtGs(paidAmount)}\n• ${balPlain}`;

  return {
    title: 'HOJA OFICIAL DE PAGO DE SALARIO',
    subtitle: `${empName} — C.I. ${empCi} (${sector}) • Pagado el ${formatDateDMY(paidDate)}`,
    companyLogo: state.companyLogo,
    bodyHtml,
    plainTextSummary,
    showSignatures: true,
  };
}

function buildSalaryReceiptDoc(): ReceiptDocument {
  const c = getCurrentSalaryCalc();
  return buildSalaryReceiptDocFromPayroll({
    id: 'preview',
    type: 'salary',
    employeeId: c.emp?.id || '',
    ownerUid: c.emp?.ownerUid || '',
    empName: c.emp?.name || 'Funcionario',
    empCi: c.emp?.ci || '—',
    sector: c.emp?.sector || '—',
    periodStart: c.periodStart,
    periodEnd: c.periodEnd,
    daysCount: c.daysCount,
    normalSec: c.normalSec,
    extraSec: c.extraSec,
    hourlyRate: c.hourlyRate,
    overtimePct: c.overtimePct,
    normalSubtotal: c.normalSubtotal,
    extraSubtotal: c.extraSubtotal,
    previousBalance: c.previousBalance,
    advanceAmount: c.advanceAmount,
    ipsDeduction: c.ipsDeduction,
    netTotal: c.netTotal,
    ipsApplied: c.applyIps,
    paidDate: c.paidDate,
    paidAmount: c.paidAmount,
    remainingBalance: c.remainingBalance,
    dayDetails: c.dayDetails,
    summary: '',
  });
}

function openPaySheetModal(docObj: ReceiptDocument, filename: string, modalTitle: string): void {
  activePaySheetDoc = docObj;
  activePaySheetFilename = filename;
  const modal = $('paySheetModal');
  const titleEl = $('paySheetModalTitle');
  const bodyEl = $('paySheetPreviewBody');
  const waBtn = $<HTMLAnchorElement>('paySheetWaBtn');
  if (titleEl) titleEl.textContent = modalTitle;
  if (bodyEl) bodyEl.innerHTML = renderPrintableReceipt(docObj);
  if (waBtn) waBtn.href = buildWhatsappUrls(docObj.plainTextSummary).anyContactUrl;
  modal?.classList.remove('hidden');
}

function closePaySheetModal(): void {
  $('paySheetModal')?.classList.add('hidden');
}

function printActivePaySheet(): void {
  if (!activePaySheetDoc) return;
  triggerPrintReceipt(activePaySheetDoc);
}

function downloadActivePaySheetPdf(): void {
  if (!activePaySheetDoc) return;
  downloadReceiptHtmlForPdf(activePaySheetFilename, activePaySheetDoc);
  showToast('Hoja descargada lista para guardar como PDF', 'ok');
}

function openSalarySheetPreview(): void {
  const c = getCurrentSalaryCalc();
  const slug = (c.emp?.name || 'salario').replace(/[^a-zA-Z0-9]+/g, '_');
  openPaySheetModal(
    buildSalaryReceiptDoc(),
    `Hoja_Pago_${slug}_${c.paidDate}.html`,
    `📄 Vista Previa — Hoja de Pago (${c.emp?.name || 'Funcionario'})`
  );
}

function openHistoricalPayrollSheet(payrollId: string): void {
  const p = state.payrolls.find((item) => item.id === payrollId);
  if (!p) {
    showToast('Liquidación no encontrada', 'err');
    return;
  }
  const slug = (p.empName || 'salario').replace(/[^a-zA-Z0-9]+/g, '_');
  const dt = p.paidDate || p.periodEnd || todayStr();
  openPaySheetModal(
    buildSalaryReceiptDocFromPayroll(p),
    `Hoja_Pago_${slug}_${dt}.html`,
    `📄 Hoja de Pago — ${p.empName} (${formatDateDMY(dt)})`
  );
}

function printSalaryReceipt(): void {
  triggerPrintReceipt(buildSalaryReceiptDoc());
}

function downloadSalaryPdf(): void {
  const c = getCurrentSalaryCalc();
  const slug = (c.emp?.name || 'salario').replace(/[^a-zA-Z0-9]+/g, '_');
  downloadReceiptHtmlForPdf(`Hoja_Pago_${slug}_${c.paidDate}.html`, buildSalaryReceiptDoc());
  showToast('Hoja de pago lista para guardar como PDF (abre el archivo y presiona Imprimir / Guardar PDF)', 'ok');
}

function normalizeSearchText(text: string): string {
  return (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function syncPayHistEmpDropdown(): void {
  const sel = $<HTMLSelectElement>('payHistEmp');
  if (!sel) return;
  const prev = sel.value;
  const byKey = new Map<string, { id: string; label: string; name: string }>();
  for (const e of state.employees) {
    byKey.set(e.id, { id: e.id, name: e.name, label: `${e.name} — ${e.ci} (${e.sector})` });
  }
  for (const p of state.payrolls) {
    if (p.employeeId && !byKey.has(p.employeeId)) {
      byKey.set(p.employeeId, {
        id: p.employeeId,
        name: p.empName,
        label: `${p.empName} — ${p.empCi || '—'} (${p.sector || '—'})`,
      });
    }
  }
  const sorted = Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
  sel.innerHTML =
    `<option value="">Todos los empleados</option>` +
    sorted.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.label)}</option>`).join('');
  if (prev && byKey.has(prev)) sel.value = prev;
}

function getFilteredPayrollHistory(): {
  items: PayrollLiquidationDoc[];
  searchRaw: string;
  empId: string;
  empLabel: string;
  from: string;
  to: string;
} {
  const searchRaw = ($<HTMLInputElement>('payHistSearch')?.value || '').trim();
  const searchNorm = normalizeSearchText(searchRaw);
  const empSel = $<HTMLSelectElement>('payHistEmp');
  const empId = empSel?.value || '';
  const from = ($<HTMLInputElement>('payHistFrom')?.value || '').trim();
  const to = ($<HTMLInputElement>('payHistTo')?.value || '').trim();

  const items = state.payrolls.filter((p) => {
    if (empId && p.employeeId !== empId) return false;
    if (searchNorm) {
      const hay = normalizeSearchText(`${p.empName} ${p.empCi} ${p.sector}`);
      if (!hay.includes(searchNorm)) return false;
    }
    const pDate = p.paidDate || p.periodEnd || '';
    if (from && pDate && pDate < from) return false;
    if (to && pDate && pDate > to) return false;
    return true;
  });

  let empLabel = 'Todos los empleados';
  if (empId) {
    const found =
      state.employees.find((e) => e.id === empId)?.name ||
      items[0]?.empName ||
      empSel?.selectedOptions[0]?.textContent ||
      'Empleado';
    empLabel = found;
  } else if (searchRaw) {
    empLabel = `Búsqueda "${searchRaw}"`;
  }

  return { items, searchRaw, empId, empLabel, from, to };
}

function onPayHistSearchInput(): void {
  const empSel = $<HTMLSelectElement>('payHistEmp');
  if (empSel && empSel.value) empSel.value = '';
  renderPayrollHistory();
}

function onPayHistEmpSelect(): void {
  const searchEl = $<HTMLInputElement>('payHistSearch');
  if (searchEl && searchEl.value) searchEl.value = '';
  renderPayrollHistory();
}

function clearPayrollHistoryFilters(): void {
  const s = $<HTMLInputElement>('payHistSearch');
  const e = $<HTMLSelectElement>('payHistEmp');
  const f = $<HTMLInputElement>('payHistFrom');
  const t = $<HTMLInputElement>('payHistTo');
  if (s) s.value = '';
  if (e) e.value = '';
  if (f) f.value = '';
  if (t) t.value = '';
  renderPayrollHistory();
}

function openPayrollHistoryExtractSheet(): void {
  const { items, empLabel, from, to } = getFilteredPayrollHistory();
  if (!items.length) {
    showToast('No hay pagos en el historial con el filtro actual', 'info');
    return;
  }

  let totNormSec = 0;
  let totExtSec = 0;
  let totNormGs = 0;
  let totExtGs = 0;
  let totAdv = 0;
  let totIps = 0;
  let totNet = 0;
  let totPaid = 0;

  const rowsHtml = items
    .map((p) => {
      const paidDate = p.paidDate || p.periodEnd || '';
      const adv = Math.max(0, Math.round(Number(p.advanceAmount || 0)));
      const paidAmt = typeof p.paidAmount === 'number' ? p.paidAmount : Math.max(0, p.netTotal);
      const remBal = typeof p.remainingBalance === 'number' ? p.remainingBalance : p.netTotal - paidAmt;
      totNormSec += p.normalSec || 0;
      totExtSec += p.extraSec || 0;
      totNormGs += p.normalSubtotal || 0;
      totExtGs += p.extraSubtotal || 0;
      totAdv += adv;
      totIps += p.ipsDeduction || 0;
      totNet += p.netTotal || 0;
      totPaid += paidAmt;

      const balText =
        remBal > 0 ? `+${fmtGs(remBal)} (A favor)` : remBal < 0 ? `${fmtGs(remBal)} (Anticipo)` : 'Saldado';
      return `<tr>
        <td style="white-space:nowrap"><strong>${escapeHtml(formatDateDMY(paidDate))}</strong><div style="font-size:10px;color:#475569">${escapeHtml(formatDateDMY(p.periodStart))} → ${escapeHtml(formatDateDMY(p.periodEnd))}</div></td>
        <td><strong>${escapeHtml(p.empName)}</strong><div style="font-size:10px;color:#475569">${escapeHtml(p.empCi || '—')} • ${escapeHtml(p.sector)}</div></td>
        <td style="text-align:right;white-space:nowrap">${escapeHtml(fmtHoursDec(p.normalSec))} / <span style="color:#1d4ed8">${escapeHtml(fmtHoursDec(p.extraSec))}</span></td>
        <td style="text-align:right;white-space:nowrap;color:#b45309">${adv > 0 ? `-${escapeHtml(fmtGs(adv))}` : '0 Gs.'}</td>
        <td style="text-align:right;white-space:nowrap">${escapeHtml(fmtGs(p.netTotal))}</td>
        <td style="text-align:right;white-space:nowrap;font-weight:800;color:#15803d">${escapeHtml(fmtGs(paidAmt))}</td>
        <td style="text-align:right;white-space:nowrap;font-weight:700">${escapeHtml(balText)}</td>
      </tr>`;
    })
    .join('');

  const rangeLabel =
    from || to
      ? `${from ? formatDateDMY(from) : 'Inicio'} al ${to ? formatDateDMY(to) : 'Hoy'}`
      : 'Todo el historial';

  const bodyHtml = `
    <p style="font-size:12px;margin-bottom:10px;line-height:1.5">
      <strong>Extracto por Empleado:</strong> ${escapeHtml(empLabel)} &nbsp;|&nbsp;
      <strong>Rango de fechas:</strong> ${escapeHtml(rangeLabel)} &nbsp;|&nbsp;
      <strong>Pagos registrados:</strong> ${items.length}
    </p>
    <table style="font-size:11px">
      <thead>
        <tr>
          <th>Pagado en Fecha / Período</th>
          <th>Empleado</th>
          <th style="text-align:right">Norm / Extra</th>
          <th style="text-align:right">Anticipo</th>
          <th style="text-align:right">Ganado Neto</th>
          <th style="text-align:right">Cobrado (Pagado)</th>
          <th style="text-align:right">Saldo</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
        <tr style="background:#f1f5f9;font-weight:900">
          <td colspan="2">TOTALES DEL EXTRACTO (${items.length} pago${items.length === 1 ? '' : 's'})</td>
          <td style="text-align:right;white-space:nowrap">${escapeHtml(fmtHoursDec(totNormSec))} / ${escapeHtml(fmtHoursDec(totExtSec))}</td>
          <td style="text-align:right;white-space:nowrap;color:#b45309">-${escapeHtml(fmtGs(totAdv))}</td>
          <td style="text-align:right;white-space:nowrap">${escapeHtml(fmtGs(totNet))}</td>
          <td style="text-align:right;white-space:nowrap;color:#15803d">${escapeHtml(fmtGs(totPaid))}</td>
          <td style="text-align:right">—</td>
        </tr>
      </tbody>
    </table>
    <div style="margin-top:12px">
      <table>
        <thead><tr><th>Resumen Acumulado del Extracto</th><th style="text-align:right">Total (Gs.)</th></tr></thead>
        <tbody>
          ${fmtGsRow(`Total Ganado Horas Normales (${fmtHMS(totNormSec)})`, totNormGs)}
          ${fmtGsRow(`Total Ganado Horas Extras (${fmtHMS(totExtSec)})`, totExtGs)}
          ${fmtGsRow('Total Anticipos Descontados', -totAdv)}
          ${fmtGsRow('Total IPS Descontado', -totIps)}
          ${fmtGsRow('TOTAL GANADO NETO ACUMULADO', totNet, true)}
          <tr style="background:#f0fdf4;font-weight:900;font-size:13px">
            <td>💵 TOTAL COBRADO / PAGADO EN EL PERÍODO</td>
            <td style="text-align:right;color:#15803d">${escapeHtml(fmtGs(totPaid))}</td>
          </tr>
        </tbody>
      </table>
    </div>`;

  const plainTextSummary = `CARL PETERS — Extracto Histórico por Empleado\nEmpleado/Filtro: ${empLabel}\nRango: ${rangeLabel}\nPagos: ${items.length}\n• Hs. Normales: ${fmtHoursDec(totNormSec)} (${fmtGs(totNormGs)})\n• Hs. Extras: ${fmtHoursDec(totExtSec)} (${fmtGs(totExtGs)})\n• Anticipos: -${fmtGs(totAdv)}\n• Total Ganado Neto: ${fmtGs(totNet)}\n• TOTAL COBRADO / PAGADO: ${fmtGs(totPaid)}`;

  const slug = empLabel.replace(/[^a-zA-Z0-9]+/g, '_');
  openPaySheetModal(
    {
      title: `EXTRACTO POR EMPLEADO — ${empLabel.toUpperCase()}`,
      subtitle: `Historial de pagos cobrados • ${rangeLabel} (${items.length} registro${items.length === 1 ? '' : 's'})`,
      companyLogo: state.companyLogo,
      bodyHtml,
      plainTextSummary,
      showSignatures: true,
    },
    `Extracto_Pagos_${slug}_${todayStr()}.html`,
    `📋 Extracto por Empleado — ${empLabel}`
  );
}

function renderPayrollHistory(): void {
  syncPayHistEmpDropdown();
  const body = $('payHistBody');
  if (!body) return;

  const { items, empLabel, from, to } = getFilteredPayrollHistory();

  let totNormSec = 0;
  let totExtSec = 0;
  let totNet = 0;
  let totAdv = 0;
  let totPaid = 0;

  for (const p of items) {
    totNormSec += p.normalSec || 0;
    totExtSec += p.extraSec || 0;
    totNet += p.netTotal || 0;
    totAdv += Math.max(0, Math.round(Number(p.advanceAmount || 0)));
    totPaid += typeof p.paidAmount === 'number' ? p.paidAmount : Math.max(0, p.netTotal);
  }

  const rangeText =
    from || to
      ? ` • Del ${from ? formatDateDMY(from) : 'Inicio'} al ${to ? formatDateDMY(to) : 'Hoy'}`
      : ' • Todas las fechas';

  const setTxt = (id: string, val: string) => {
    const el = $(id);
    if (el) el.textContent = val;
  };
  setTxt('payHistExtractTitle', `Extracto por Empleado: ${empLabel}${rangeText}`);
  setTxt('payHistCount', `${items.length} pago${items.length === 1 ? '' : 's'}`);
  setTxt('payHistHours', `Norm: ${fmtHoursDec(totNormSec)} • Ext: ${fmtHoursDec(totExtSec)}`);
  setTxt('payHistTotNet', fmtGs(totNet));
  setTxt('payHistTotAdv', `Anticipos: ${fmtGs(totAdv)}`);
  setTxt('payHistTotPaid', fmtGs(totPaid));

  const lastBalEl = $('payHistLastBal');
  const lastDateEl = $('payHistLastDate');
  if (items.length > 0) {
    const latest = items[0];
    const latestPaidAmt =
      typeof latest.paidAmount === 'number' ? latest.paidAmount : Math.max(0, latest.netTotal);
    const latestRem =
      typeof latest.remainingBalance === 'number'
        ? latest.remainingBalance
        : latest.netTotal - latestPaidAmt;
    if (lastBalEl) {
      if (latestRem > 0) {
        lastBalEl.textContent = `+${fmtGs(latestRem)} (A favor)`;
        lastBalEl.style.color = '#16a34a';
      } else if (latestRem < 0) {
        lastBalEl.textContent = `${fmtGs(latestRem)} (Anticipo)`;
        lastBalEl.style.color = '#dc2626';
      } else {
        lastBalEl.textContent = 'Saldado (0 Gs.)';
        lastBalEl.style.color = '#0f172a';
      }
    }
    if (lastDateEl) {
      lastDateEl.textContent = `Último pago: ${formatDateDMY(latest.paidDate || latest.periodEnd)}`;
    }
  } else {
    if (lastBalEl) {
      lastBalEl.textContent = 'Sin registros';
      lastBalEl.style.color = '#64748b';
    }
    if (lastDateEl) lastDateEl.textContent = 'Ajusta nombre o fechas';
  }

  const rows = items.slice(0, 100).map((p) => {
    const paidDate = p.paidDate || p.periodEnd;
    const adv = Math.max(0, Math.round(Number(p.advanceAmount || 0)));
    const paidAmt = typeof p.paidAmount === 'number' ? p.paidAmount : Math.max(0, p.netTotal);
    const remBal = typeof p.remainingBalance === 'number' ? p.remainingBalance : p.netTotal - paidAmt;
    const balHtml =
      remBal > 0
        ? `<span class="pill-ok">+${fmtGs(remBal)} (A favor)</span>`
        : remBal < 0
          ? `<span class="pill-warn">${fmtGs(remBal)} (Anticipo)</span>`
          : `<span class="pill-gray">Saldado</span>`;
    const advHtml =
      adv > 0
        ? `<div style="font-size:10.5px;color:#b45309;font-weight:700">Anticipo: -${fmtGs(adv)}</div>`
        : '';
    return `<tr>
      <td>
        <div><strong>${escapeHtml(formatDateDMY(paidDate))}</strong> <span class="pill-blue">${p.type === 'legal' ? 'Legal' : 'Salario'}</span></div>
        <div style="font-size:10.5px;color:#64748b">${escapeHtml(formatDateDMY(p.periodStart))} → ${escapeHtml(formatDateDMY(p.periodEnd))}</div>
      </td>
      <td><strong>${escapeHtml(p.empName)}</strong><div style="font-size:10.5px;color:#64748b">C.I. ${escapeHtml(p.empCi || '—')} • ${escapeHtml(p.sector)}</div></td>
      <td style="white-space:nowrap;font-size:11.5px">
        <div>Norm: <strong>${escapeHtml(fmtHoursDec(p.normalSec))}</strong></div>
        <div style="color:#1d4ed8">Ext: <strong>${escapeHtml(fmtHoursDec(p.extraSec))}</strong></div>
      </td>
      <td>
        <div><strong>${fmtGs(p.netTotal)}</strong></div>
        ${advHtml}
      </td>
      <td style="color:#15803d;font-weight:800">${fmtGs(paidAmt)}</td>
      <td>${balHtml}</td>
      <td><button type="button" class="btn btn-pri btn-sm" onclick="openHistoricalPayrollSheet('${escapeHtml(p.id)}')">📄 Ver Hoja</button></td>
    </tr>`;
  });
  body.innerHTML = rows.length
    ? rows.join('')
    : `<tr><td colspan="7" style="text-align:center;color:#64748b;padding:14px">No se encontraron pagos para este filtro de empleado / fechas.</td></tr>`;
}

// === RRHH SUB 2: CALCULADORA LEGAL PARAGUAY ===
interface LegalExtraConcept {
  id: string;
  concept: string;
  amount: number;
}

let legalExtraCounter = 1;
let legalExtraConcepts: LegalExtraConcept[] = [{ id: 'leg_c_1', concept: '', amount: 0 }];

function renderLegalExtraRows(): void {
  const tbody = $('legExtraBody');
  if (!tbody) return;
  tbody.innerHTML = legalExtraConcepts
    .map((item, idx) => {
      const label = idx === 0 ? '6. Concepto Manual (Comisión / Viático)' : `6.${idx + 1}. Concepto Adicional`;
      const removeBtn =
        legalExtraConcepts.length > 1
          ? `<button type="button" class="btn btn-err btn-sm no-print" style="padding:4px 7px" data-leg-remove="${escapeHtml(item.id)}" title="Quitar fila">✕</button>`
          : '';
      return `<tr style="background:#f8fafc">
        <td><strong>${label}</strong></td>
        <td>
          <input type="text" maxlength="80" placeholder="Ej. Comisión, Viático, Bonificación" value="${escapeHtml(item.concept)}" data-leg-concept="${escapeHtml(item.id)}"/>
        </td>
        <td style="text-align:right">
          <div style="display:inline-flex;align-items:center;justify-content:flex-end;gap:6px">
            <input type="number" min="0" step="1000" value="${item.amount}" data-leg-amount="${escapeHtml(item.id)}" style="width:140px;text-align:right;font-weight:800;color:#15803d" aria-label="Monto manual en guaraníes"/>
            ${removeBtn}
          </div>
        </td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll<HTMLInputElement>('[data-leg-concept]').forEach((inp) => {
    inp.oninput = () => {
      const row = legalExtraConcepts.find((r) => r.id === inp.dataset.legConcept);
      if (row) {
        row.concept = inp.value.slice(0, 80);
        recalcLegalLive();
      }
    };
  });

  tbody.querySelectorAll<HTMLInputElement>('[data-leg-amount]').forEach((inp) => {
    inp.oninput = () => {
      const row = legalExtraConcepts.find((r) => r.id === inp.dataset.legAmount);
      if (row) {
        row.amount = Math.max(0, Math.round(Number(inp.value) || 0));
        recalcLegalLive();
      }
    };
  });

  tbody.querySelectorAll<HTMLButtonElement>('[data-leg-remove]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.legRemove || '';
      if (id) removeLegalConceptRow(id);
    };
  });
}

function addLegalConceptRow(): void {
  legalExtraCounter += 1;
  const newId = `leg_c_${legalExtraCounter}`;
  legalExtraConcepts.push({ id: newId, concept: '', amount: 0 });
  renderLegalExtraRows();
  recalcLegalLive();
  const newInput = document.querySelector<HTMLInputElement>(`[data-leg-concept="${newId}"]`);
  if (newInput) newInput.focus();
}

function removeLegalConceptRow(id: string): void {
  legalExtraConcepts = legalExtraConcepts.filter((r) => r.id !== id);
  if (!legalExtraConcepts.length) {
    legalExtraCounter += 1;
    legalExtraConcepts = [{ id: `leg_c_${legalExtraCounter}`, concept: '', amount: 0 }];
  }
  renderLegalExtraRows();
  recalcLegalLive();
}

function onLegReasonChange(): void {
  const reason = $<HTMLSelectElement>('legReason')?.value || 'despido_injustificado';
  const customEl = $<HTMLInputElement>('legCustomReason');
  if (customEl) {
    const isOther = reason === 'otro';
    customEl.classList.toggle('hidden', !isOther);
    if (isOther) customEl.focus();
  }
  recalcLegalLive();
}

let legWageSource: 'hourly' | 'monthly' = 'hourly';
let legInitializedEmpId = '';

function onLegHourlyRateInput(): void {
  const hr = Math.max(0, Number($<HTMLInputElement>('legHourlyRate')?.value) || 0);
  const salEl = $<HTMLInputElement>('legSalary');
  if (hr > 0) {
    legWageSource = 'hourly';
    if (salEl) salEl.value = String(Math.round(hr * 8 * 30));
  } else {
    legWageSource = 'monthly';
  }
  recalcLegalLive();
}

function onLegSalaryInput(): void {
  const sal = Math.max(0, Number($<HTMLInputElement>('legSalary')?.value) || 0);
  const hrEl = $<HTMLInputElement>('legHourlyRate');
  legWageSource = 'monthly';
  if (hrEl) {
    hrEl.value = sal > 0 ? String(Math.round(sal / 240)) : '0';
  }
  recalcLegalLive();
}

function onLegEmpChange(): void {
  const empId = $<HTMLSelectElement>('legEmp')?.value || '';
  const emp = state.employees.find((e) => e.id === empId);
  if (!emp) return;
  legInitializedEmpId = emp.id;

  const hireEl = $<HTMLInputElement>('legHireDate');
  const hrEl = $<HTMLInputElement>('legHourlyRate');
  const salEl = $<HTMLInputElement>('legSalary');
  const pendEl = $<HTMLInputElement>('legPendingDays');
  const manYrsEl = $<HTMLInputElement>('legManualYears');
  const ipsEl = $<HTMLInputElement>('legApplyIps');

  if (hireEl) hireEl.value = emp.hireDate || todayStr();
  if (manYrsEl) manYrsEl.value = '0';

  const empNormalRate = Math.max(0, Number(emp.hourlyRate ?? 0));
  if (empNormalRate > 0) {
    legWageSource = 'hourly';
    if (hrEl) hrEl.value = String(empNormalRate);
    // Jornal diario ordinario = Hora Normal × 8h; Salario ordinario mensual (30 días) = Jornal × 30 (sin horas extras)
    if (salEl) salEl.value = String(Math.round(empNormalRate * 8 * 30));
  } else {
    legWageSource = 'monthly';
    if (hrEl) hrEl.value = '0';
    if (salEl) salEl.value = '2798309';
  }

  if (ipsEl) {
    ipsEl.checked = Boolean(emp.hasIps);
  }
  // Connect with unclosed ordinary worked days strictly after lastClosedDate (never summing overtime Gs.)
  if (pendEl) {
    const lastClosed = emp.lastClosedDate || '';
    const today = todayStr();
    const openWorkedDays = Object.values(state.marks).filter((m) => {
      if (m.employeeId !== emp.id) return false;
      if (lastClosed && m.date <= lastClosed) return false;
      if (m.date > today) return false;
      const day = computeDayHours(m, m.date, state.rules, m.date === today);
      return day.normSec > 0 || day.baseWorkedSec > 0;
    }).length;
    pendEl.value = String(Math.min(31, openWorkedDays));
  }
  recalcLegalLive();
}

function clearLegalForm(): void {
  const t = todayStr();
  const setVal = (id: string, val: string) => {
    const el = $<HTMLInputElement>(id);
    if (el) el.value = val;
  };
  legWageSource = 'hourly';
  setVal('legHireDate', t);
  setVal('legExitDate', t);
  setVal('legHourlyRate', '0');
  setVal('legSalary', '0');
  setVal('legPendingDays', '0');
  setVal('legManualYears', '0');
  setVal('legUnpaidVac', '0');
  setVal('legCustomReason', '');
  const reasonEl = $<HTMLSelectElement>('legReason');
  if (reasonEl) reasonEl.value = 'despido_injustificado';
  $<HTMLInputElement>('legCustomReason')?.classList.add('hidden');

  legalExtraCounter += 1;
  legalExtraConcepts = [{ id: `leg_c_${legalExtraCounter}`, concept: '', amount: 0 }];
  renderLegalExtraRows();

  const ipsEl = $<HTMLInputElement>('legApplyIps');
  if (ipsEl) ipsEl.checked = false;
  recalcLegalLive();
  showToast('Pantalla de Liquidación Legal limpia', 'info');
}

function getCurrentLegalCalc() {
  const empId = $<HTMLSelectElement>('legEmp')?.value || '';
  const emp = state.employees.find((e) => e.id === empId) || null;
  const hireDate = $<HTMLInputElement>('legHireDate')?.value || emp?.hireDate || todayStr();
  const exitDate = $<HTMLInputElement>('legExitDate')?.value || todayStr();
  const reason = ($<HTMLSelectElement>('legReason')?.value || 'despido_injustificado') as
    | 'despido_injustificado'
    | 'renuncia'
    | 'despido_justificado'
    | 'periodo_prueba'
    | 'otro';
  const customReason = ($<HTMLInputElement>('legCustomReason')?.value || '').trim().slice(0, 80);
  const reasonMap: Record<string, string> = {
    despido_injustificado: 'Despido Injustificado',
    renuncia: 'Renuncia Voluntaria',
    despido_justificado: 'Despido Justificado',
    periodo_prueba: 'Período de Prueba (< 6 meses)',
    otro: customReason || 'Otro motivo',
  };
  const reasonLabel = reasonMap[reason] || reason;

  const normalHourlyRate = Math.max(0, Number($<HTMLInputElement>('legHourlyRate')?.value) || 0);
  const monthlySalary = Math.max(0, Number($<HTMLInputElement>('legSalary')?.value) || 0);
  const pendingDays = Math.max(0, Number($<HTMLInputElement>('legPendingDays')?.value) || 0);
  const manualYearsWorked = Math.max(0, Number($<HTMLInputElement>('legManualYears')?.value) || 0);
  const unpaidVacationDays = Math.max(0, Number($<HTMLInputElement>('legUnpaidVac')?.value) || 0);
  const activeExtraConcepts = legalExtraConcepts
    .map((item, idx) => ({
      id: item.id,
      concept: item.concept.trim().slice(0, 80) || (idx === 0 ? 'Comisión / Viático / Bonificación' : `Concepto Adicional ${idx + 1}`),
      amount: Math.max(0, Math.round(Number(item.amount) || 0)),
    }))
    .filter((item) => item.amount > 0);
  const manualAmount = activeExtraConcepts.reduce((sum, item) => sum + item.amount, 0);
  const applyIps = Boolean($<HTMLInputElement>('legApplyIps')?.checked);

  const res = computeParaguayLegalLiquidation({
    hireDate,
    exitDate,
    monthlySalary,
    normalHourlyRate,
    useHourlyRateBase: legWageSource === 'hourly' && normalHourlyRate > 0,
    reason,
    pendingDays,
    manualYearsWorked,
    unpaidVacationDays,
    manualBonusGs: manualAmount,
    applyIps,
  });

  return {
    emp,
    hireDate,
    exitDate,
    reason,
    customReason,
    reasonLabel,
    normalHourlyRate,
    monthlySalary: res.ordinaryMonthlySalary,
    pendingDays,
    manualYearsWorked,
    unpaidVacationDays,
    activeExtraConcepts,
    manualAmount,
    applyIps,
    res,
  };
}

function recalcLegalLive(): void {
  const c = getCurrentLegalCalc();
  const { res } = c;
  const setTxt = (id: string, val: string) => {
    const el = $(id);
    if (el) el.textContent = val;
  };

  setTxt(
    'legDailyWageBadge',
    res.usedHourlyRateBase
      ? `Jornal Diario Base: ${fmtGs(res.dailyWage)} (${fmtGs(res.normalHourlyRate)}/h × 8h • Sin horas extras)`
      : `Jornal Diario Base: ${fmtGs(res.dailyWage)} (Salario ordinario ÷ 30 • Sin horas extras)`
  );

  setTxt(
    'legTenureBadge',
    `Antigüedad: ${res.years} año(s), ${res.months} mes(es), ${res.days} día(s)${res.usedManualYears ? ' (manual)' : ''}`
  );

  const ruleNoteEl = $('legRuleNote');
  if (ruleNoteEl) {
    ruleNoteEl.innerHTML = res.isUnderSixMonths
      ? `<div class="pill-warn">Antigüedad menor a 6 meses: según Código Laboral PY solo corresponde salario pendiente, aguinaldo proporcional y vacaciones (sobre jornal diario ordinario, sin horas extras).</div>`
      : c.reason !== 'despido_injustificado'
        ? `<div class="pill-blue">Motivo (${escapeHtml(c.reasonLabel)}): sin preaviso ni indemnización por antigüedad automática. Cálculo sobre jornal ordinario (${fmtGs(res.dailyWage)}/día, sin horas extras).</div>`
        : `<div class="pill-ok">Despido Injustificado: incluye Preaviso (${res.preavisoDays} días) + Indemnización por Antigüedad (${res.indemYearsCount} año(s) × 15 días = ${res.indemDays} días) sobre jornal diario ordinario (${fmtGs(res.dailyWage)}/día — excluye horas extras).</div>`;
  }

  setTxt('legRow1Det', `${c.pendingDays} días × ${fmtGs(res.dailyWage)} jornal ordinario (Imponible IPS)`);
  setTxt('legRow1Amt', fmtGs(res.pendingSalaryGs));
  setTxt('legRow2Amt', fmtGs(res.aguinaldoGs));
  setTxt('legRow3Det', `Escala ${res.vacAnnualDays}d (${c.unpaidVacationDays} caus. + ${res.vacPropDays} prop.) × ${fmtGs(res.dailyWage)}`);
  setTxt('legRow3Amt', fmtGs(res.vacacionesGs));
  setTxt('legRow4Det', `${res.preavisoDays} días × ${fmtGs(res.dailyWage)} — Libre de IPS`);
  setTxt('legRow4Amt', fmtGs(res.preavisoGs));
  setTxt('legRow5Det', `${res.indemDays} días (15d/año o frac. >6m) × ${fmtGs(res.dailyWage)} — Libre de IPS`);
  setTxt('legRow5Amt', fmtGs(res.indemnizacionGs));
  setTxt('legRow7Det', `Solo sobre imponibles (${fmtGs(res.imponibleBaseGs)})`);
  setTxt('legRow7Amt', `- ${fmtGs(res.ipsDeductionGs)}`);
  setTxt('legNetTotal', fmtGs(res.netTotalGs));

  const wa = buildWhatsappUrls(buildLegalReceiptDoc().plainTextSummary);
  const waSup = $<HTMLAnchorElement>('legWaSupport');
  const waAny = $<HTMLAnchorElement>('legWaAny');
  if (waSup) waSup.href = wa.supportUrl;
  if (waAny) waAny.href = wa.anyContactUrl;
}

function buildLegalReceiptDoc(): ReceiptDocument {
  const c = getCurrentLegalCalc();
  const { res } = c;
  const empName = c.emp?.name || 'Funcionario';
  const empCi = c.emp?.ci || '—';
  const sector = c.emp?.sector || '—';

  const baseDesc = res.usedHourlyRateBase
    ? `Hora Normal ${fmtGs(res.normalHourlyRate)} × 8h = Jornal Diario Base ${fmtGs(res.dailyWage)} (sin horas extras)`
    : `Salario Ordinario ${fmtGs(res.ordinaryMonthlySalary)} ÷ 30 = Jornal Diario Base ${fmtGs(res.dailyWage)} (sin horas extras)`;

  const manualRowsHtml = c.activeExtraConcepts
    .map((item) => fmtGsRow(`Concepto Manual: ${item.concept}`, item.amount))
    .join('');
  const manualWaLines = c.activeExtraConcepts
    .map((item) => `\n• ${item.concept}: ${fmtGs(item.amount)}`)
    .join('');

  const bodyHtml = `
    <p style="font-size:12px;margin-bottom:8px">
      <strong>Funcionario:</strong> ${escapeHtml(empName)} | <strong>C.I.:</strong> ${escapeHtml(empCi)} | <strong>Sector:</strong> ${escapeHtml(sector)}<br/>
      <strong>Ingreso:</strong> ${escapeHtml(c.hireDate)} | <strong>Salida:</strong> ${escapeHtml(c.exitDate)} | <strong>Antigüedad:</strong> ${res.years}a ${res.months}m ${res.days}d<br/>
      <strong>Motivo:</strong> ${escapeHtml(c.reasonLabel)} | <strong>Base Ordinaria:</strong> ${escapeHtml(baseDesc)}
    </p>
    <table>
      <thead><tr><th>Concepto (Código Laboral PY — Exclusivo Salario Ordinario)</th><th style="text-align:right">Importe (Gs.)</th></tr></thead>
      <tbody>
        ${fmtGsRow(`Salario Pendiente (${c.pendingDays} días × ${fmtGs(res.dailyWage)})`, res.pendingSalaryGs)}
        ${fmtGsRow('Aguinaldo Proporcional (1/12 sobre salario ordinario — Libre de IPS)', res.aguinaldoGs)}
        ${fmtGsRow(`Vacaciones Causadas/Prop. Art. 218 (escala ${res.vacAnnualDays}d × ${fmtGs(res.dailyWage)})`, res.vacacionesGs)}
        ${fmtGsRow(`Preaviso Art. 87 (${res.preavisoDays} días × ${fmtGs(res.dailyWage)})`, res.preavisoGs)}
        ${fmtGsRow(`Indemnización Antigüedad Art. 91 (${res.indemDays} días × ${fmtGs(res.dailyWage)})`, res.indemnizacionGs)}
        ${manualRowsHtml}
        ${fmtGsRow('Descuento IPS (9% solo sobre conceptos imponibles)', -res.ipsDeductionGs)}
        ${fmtGsRow('TOTAL NETO LIQUIDACIÓN FINAL', res.netTotalGs, true)}
      </tbody>
    </table>`;

  const plainTextSummary = `CARL PETERS — Liquidación Final Legal (PY)\nFuncionario: ${empName} (C.I. ${empCi})\nIngreso: ${c.hireDate} | Salida: ${c.exitDate} (${res.years}a ${res.months}m)\nMotivo: ${c.reasonLabel}\nBase: ${baseDesc}\n• Salario Pendiente (${c.pendingDays}d): ${fmtGs(res.pendingSalaryGs)}\n• Aguinaldo Prop.: ${fmtGs(res.aguinaldoGs)}\n• Vacaciones Art. 218: ${fmtGs(res.vacacionesGs)}\n• Preaviso Art. 87 (${res.preavisoDays}d): ${fmtGs(res.preavisoGs)}\n• Indemnización Art. 91 (${res.indemDays}d): ${fmtGs(res.indemnizacionGs)}${manualWaLines}\n• IPS 9%: -${fmtGs(res.ipsDeductionGs)}\nTOTAL NETO: ${fmtGs(res.netTotalGs)}`;

  return {
    title: 'RECIBO OFICIAL DE LIQUIDACIÓN FINAL E INDEMNIZACIÓN',
    subtitle: `Código Laboral de la República del Paraguay — ${empName} (C.I. ${empCi})`,
    companyLogo: state.companyLogo,
    bodyHtml,
    plainTextSummary,
    showSignatures: true,
  };
}

async function saveLegalLiquidation(): Promise<void> {
  if (localStorage.getItem(ADM_KEY) !== '1') {
    showToast('Desbloquea el Panel Administrador primero', 'err');
    return;
  }
  const c = getCurrentLegalCalc();
  if (!c.emp) {
    showToast('Selecciona un funcionario', 'err');
    return;
  }
  const ok = await openModal({
    title: `Registrar Liquidación Legal — ${c.emp.name}`,
    body: `Motivo: ${c.reasonLabel}\nJornal diario ordinario (sin extras): ${fmtGs(c.res.dailyWage)}\n¿Confirmas registrar la liquidación final legal por ${fmtGs(c.res.netTotalGs)}?`,
    confirmText: 'Guardar Liquidación',
    confirmClass: 'btn-ok',
  });
  if (!ok) return;

  const payrollId = generateDocId('leg');
  const manualPart = c.activeExtraConcepts.length
    ? `, ${c.activeExtraConcepts.map((item) => `${item.concept} ${fmtGs(item.amount)}`).join(', ')}`
    : '';
  const summaryText = `Liquidación Legal (${c.reasonLabel}) — Jornal ordinario ${fmtGs(c.res.dailyWage)} (sin extras): Salario ${fmtGs(c.res.pendingSalaryGs)}, Ag. ${fmtGs(c.res.aguinaldoGs)}, Vac. ${fmtGs(c.res.vacacionesGs)}, Preav. ${fmtGs(c.res.preavisoGs)}, Indem. ${fmtGs(c.res.indemnizacionGs)}${manualPart}.`.slice(
    0,
    SCHEMA_LIMITS.SUMMARY_MAX
  );

  const canWriteCloud = await hasActiveCloudAdminSilently();
  const ownerUid = c.emp.ownerUid || currentUser?.uid || 'admin_local';
  const legalRecord: PayrollLiquidationDoc = {
    id: payrollId,
    type: 'legal',
    employeeId: c.emp.id,
    ownerUid,
    empName: c.emp.name,
    empCi: c.emp.ci,
    sector: c.emp.sector,
    periodStart: c.hireDate,
    periodEnd: c.exitDate,
    daysCount: c.res.totalDaysService,
    normalSec: 0,
    extraSec: 0,
    hourlyRate: c.normalHourlyRate || c.emp.hourlyRate || 0,
    overtimePct: 0,
    normalSubtotal: c.res.pendingSalaryGs + c.res.vacacionesGs,
    extraSubtotal: c.res.aguinaldoGs + c.res.preavisoGs + c.res.indemnizacionGs + c.res.manualBonusGs,
    previousBalance: 0,
    ipsDeduction: c.res.ipsDeductionGs,
    netTotal: c.res.netTotalGs,
    ipsApplied: c.applyIps,
    summary: summaryText,
    createdAt: new Date().toISOString(),
  };

  let synced = false;
  if (canWriteCloud && currentUser) {
    try {
      await setDoc(doc(db, 'payrolls', payrollId), {
        type: 'legal',
        employeeId: c.emp.id,
        ownerUid,
        empName: c.emp.name,
        empCi: c.emp.ci,
        sector: c.emp.sector,
        periodStart: c.hireDate,
        periodEnd: c.exitDate,
        daysCount: c.res.totalDaysService,
        normalSec: 0,
        extraSec: 0,
        hourlyRate: c.normalHourlyRate || c.emp.hourlyRate || 0,
        overtimePct: 0,
        normalSubtotal: c.res.pendingSalaryGs + c.res.vacacionesGs,
        extraSubtotal: c.res.aguinaldoGs + c.res.preavisoGs + c.res.indemnizacionGs + c.res.manualBonusGs,
        previousBalance: 0,
        ipsDeduction: c.res.ipsDeductionGs,
        netTotal: c.res.netTotalGs,
        ipsApplied: c.applyIps,
        summary: summaryText,
        createdAt: serverTimestamp(),
      });
      synced = true;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `payrolls/${payrollId}`);
    }
  }

  if (!synced) {
    const pending = loadPendingAdminSync();
    pending.payrolls.unshift(legalRecord);
    savePendingAdminSync(pending);
  }

  state.payrolls = [legalRecord, ...state.payrolls.filter((p) => p.id !== payrollId)].sort((a, b) =>
    b.periodEnd.localeCompare(a.periodEnd)
  );
  saveLocalCache();
  renderPayrollHistory();
  renderExtractos();
  renderRanking();
  showToast('✓ Liquidación legal registrada correctamente', 'ok');
}

function printLegalReceipt(): void {
  triggerPrintReceipt(buildLegalReceiptDoc());
}

function downloadLegalPdf(): void {
  const c = getCurrentLegalCalc();
  const slug = (c.emp?.name || 'legal').replace(/[^a-zA-Z0-9]+/g, '_');
  downloadReceiptHtmlForPdf(`Liquidacion_Legal_${slug}_${todayStr()}.html`, buildLegalReceiptDoc());
  showToast('Liquidación legal lista para PDF', 'ok');
}

// === RRHH SUB 3: EXTRACTOS HISTÓRICOS POR EMPLEADO Y SECTOR ===
function setExtPreset(preset: 'day' | 'month' | 'year' | 'multi'): void {
  const t = todayStr();
  const y = Number(t.slice(0, 4));
  const m = t.slice(0, 7);
  const fromEl = $<HTMLInputElement>('extFrom');
  const toEl = $<HTMLInputElement>('extTo');
  if (!fromEl || !toEl) return;

  toEl.value = t;
  if (preset === 'day') fromEl.value = t;
  else if (preset === 'month') fromEl.value = `${m}-01`;
  else if (preset === 'year') fromEl.value = `${y}-01-01`;
  else fromEl.value = `${y - 2}-01-01`;
  renderExtractos();
}

function getExtractoData() {
  const fromEl = $<HTMLInputElement>('extFrom');
  const toEl = $<HTMLInputElement>('extTo');
  const secFilter = $<HTMLSelectElement>('extSector')?.value || 'ALL';
  const from = fromEl?.value || `${currentMonthStr()}-01`;
  const to = toEl?.value || todayStr();
  const today = todayStr();

  const pays = state.payrolls.filter(
    (p) => p.periodEnd >= from && p.periodEnd <= to && (secFilter === 'ALL' || p.sector === secFilter)
  );
  const exps = state.expenses.filter(
    (e) => e.date >= from && e.date <= to && (secFilter === 'ALL' || e.sector === secFilter)
  );

  const sectorMap = new Map<string, { salary: number; pending: number; expense: number }>();
  const empMap = new Map<
    string,
    { name: string; sector: string; count: number; normalSec: number; extraSec: number; total: number }
  >();

  let totalPay = 0;
  for (const p of pays) {
    totalPay += p.netTotal;
    const s = sectorMap.get(p.sector) || { salary: 0, pending: 0, expense: 0 };
    s.salary += p.netTotal;
    sectorMap.set(p.sector, s);

    const em = empMap.get(p.employeeId) || {
      name: p.empName,
      sector: p.sector,
      count: 0,
      normalSec: 0,
      extraSec: 0,
      total: 0,
    };
    em.count += 1;
    em.normalSec += p.normalSec || 0;
    em.extraSec += p.extraSec || 0;
    em.total += p.netTotal;
    empMap.set(p.employeeId, em);
  }

  // Include active unclosed marks in [from, to] (strictly after employee's lastClosedDate) so calendar edits sync in real time
  let totalPending = 0;
  let totalPendingNormSec = 0;
  let totalPendingExtSec = 0;
  for (const emp of state.employees) {
    const empSector = emp.sector || 'General';
    if (secFilter !== 'ALL' && empSector !== secFilter) continue;
    const lastClosed = emp.lastClosedDate || '';
    let openNormSec = 0;
    let openExtSec = 0;
    for (const mk of Object.values(state.marks)) {
      if (mk.employeeId !== emp.id) continue;
      if (mk.date < from || mk.date > to) continue;
      if (lastClosed && mk.date <= lastClosed) continue;
      const { normSec, extSec } = computeDayHours(mk, mk.date, state.rules, mk.date === today);
      openNormSec += normSec;
      openExtSec += extSec;
    }
    if (openNormSec > 0 || openExtSec > 0) {
      const rate = emp.hourlyRate ?? 15000;
      const otPct = emp.overtimePct ?? 50;
      const otRate = Math.round(rate * (1 + otPct / 100));
      const pendingAmt = Math.round((openNormSec / 3600) * rate) + Math.round((openExtSec / 3600) * otRate);

      totalPending += pendingAmt;
      totalPendingNormSec += openNormSec;
      totalPendingExtSec += openExtSec;

      const s = sectorMap.get(empSector) || { salary: 0, pending: 0, expense: 0 };
      s.pending += pendingAmt;
      sectorMap.set(empSector, s);

      const em = empMap.get(emp.id) || {
        name: emp.name,
        sector: empSector,
        count: 0,
        normalSec: 0,
        extraSec: 0,
        total: 0,
      };
      em.normalSec += openNormSec;
      em.extraSec += openExtSec;
      em.total += pendingAmt;
      empMap.set(emp.id, em);
    }
  }

  let totalExp = 0;
  for (const e of exps) {
    totalExp += e.amount;
    const s = sectorMap.get(e.sector) || { salary: 0, pending: 0, expense: 0 };
    s.expense += e.amount;
    sectorMap.set(e.sector, s);
  }

  return {
    from,
    to,
    secFilter,
    totalPay,
    totalPending,
    totalPendingNormSec,
    totalPendingExtSec,
    totalExp,
    totalAll: totalPay + totalPending + totalExp,
    sectorRows: Array.from(sectorMap.entries()).sort(
      (a, b) => b[1].salary + b[1].pending + b[1].expense - (a[1].salary + a[1].pending + a[1].expense)
    ),
    empRows: Array.from(empMap.values()).sort((a, b) => b.total - a.total),
  };
}

function renderExtractos(): void {
  const d = getExtractoData();
  const setTxt = (id: string, val: string) => {
    const el = $(id);
    if (el) el.textContent = val;
  };
  setTxt('extTotPay', fmtGs(d.totalPay));
  setTxt('extTotPending', fmtGs(d.totalPending));
  setTxt('extTotPendingHrs', `Norm: ${fmtHMS(d.totalPendingNormSec)} • Ext: ${fmtHMS(d.totalPendingExtSec)}`);
  setTxt('extTotExp', fmtGs(d.totalExp));
  setTxt('extTotAll', fmtGs(d.totalAll));

  const secBody = $('extSectorBody');
  if (secBody) {
    secBody.innerHTML = d.sectorRows.length
      ? d.sectorRows
          .map(
            ([sec, v]) => `<tr>
          <td><strong>${escapeHtml(sec)}</strong></td>
          <td>${fmtGs(v.salary)}</td>
          <td style="color:#0891b2;font-weight:700">${fmtGs(v.pending)}</td>
          <td>${fmtGs(v.expense)}</td>
          <td><strong>${fmtGs(v.salary + v.pending + v.expense)}</strong></td>
        </tr>`
          )
          .join('')
      : `<tr><td colspan="5" style="text-align:center;color:#64748b;padding:12px">Sin movimientos en este rango.</td></tr>`;
  }

  const empBody = $('extEmpBody');
  if (empBody) {
    empBody.innerHTML = d.empRows.length
      ? d.empRows
          .map(
            (e) => `<tr>
          <td><strong>${escapeHtml(e.name)}</strong></td>
          <td>${escapeHtml(e.sector)}</td>
          <td>${fmtHMS(e.normalSec)}</td>
          <td style="color:#2563eb;font-weight:700">${fmtHMS(e.extraSec)}</td>
          <td>${e.count}</td>
          <td><strong>${fmtGs(e.total)}</strong></td>
        </tr>`
          )
          .join('')
      : `<tr><td colspan="6" style="text-align:center;color:#64748b;padding:12px">Sin movimientos en este rango.</td></tr>`;
  }

  const wa = buildWhatsappUrls(buildExtractoReceiptDoc().plainTextSummary);
  const waSup = $<HTMLAnchorElement>('extWaSupport');
  const waAny = $<HTMLAnchorElement>('extWaAny');
  if (waSup) waSup.href = wa.supportUrl;
  if (waAny) waAny.href = wa.anyContactUrl;
}

function buildExtractoReceiptDoc(): ReceiptDocument {
  const d = getExtractoData();
  const secHtml = d.sectorRows
    .map(
      ([sec, v]) =>
        `<tr><td>${escapeHtml(sec)}</td><td style="text-align:right">${fmtGs(v.salary)}</td><td style="text-align:right">${fmtGs(v.pending)}</td><td style="text-align:right">${fmtGs(v.expense)}</td><td style="text-align:right"><strong>${fmtGs(v.salary + v.pending + v.expense)}</strong></td></tr>`
    )
    .join('');
  const empHtml = d.empRows
    .map(
      (e) =>
        `<tr><td>${escapeHtml(e.name)}</td><td>${escapeHtml(e.sector)}</td><td style="text-align:right">${fmtHMS(e.normalSec)}</td><td style="text-align:right">${fmtHMS(e.extraSec)}</td><td style="text-align:center">${e.count}</td><td style="text-align:right"><strong>${fmtGs(e.total)}</strong></td></tr>`
    )
    .join('');

  const bodyHtml = `
    <p style="font-size:12px;margin-bottom:8px"><strong>Rango:</strong> ${escapeHtml(d.from)} al ${escapeHtml(d.to)} | <strong>Sector:</strong> ${escapeHtml(d.secFilter === 'ALL' ? 'Todos' : d.secFilter)}</p>
    <table>
      <thead><tr><th>Resumen Empresa</th><th style="text-align:right">Importe (Gs.)</th></tr></thead>
      <tbody>
        ${fmtGsRow('Total Salarios Liquidados', d.totalPay)}
        ${fmtGsRow(`Pendiente en Curso (Norm: ${fmtHMS(d.totalPendingNormSec)} / Ext: ${fmtHMS(d.totalPendingExtSec)})`, d.totalPending)}
        ${fmtGsRow('Total Gastos Manuales Inmutables', d.totalExp)}
        ${fmtGsRow('TOTAL GENERAL EMPRESA', d.totalAll, true)}
      </tbody>
    </table>
    <h4 style="margin-top:14px;font-size:13px">Total Gastado por Sector</h4>
    <table><thead><tr><th>Sector</th><th style="text-align:right">Liquidado</th><th style="text-align:right">Pendiente</th><th style="text-align:right">Gastos</th><th style="text-align:right">Total</th></tr></thead><tbody>${secHtml || '<tr><td colspan="5">Sin datos</td></tr>'}</tbody></table>
    <h4 style="margin-top:14px;font-size:13px">Extracto por Empleado</h4>
    <table><thead><tr><th>Empleado</th><th>Sector</th><th style="text-align:right">H. Normales</th><th style="text-align:right">H. Extras</th><th style="text-align:center">Liq.</th><th style="text-align:right">Total (Gs.)</th></tr></thead><tbody>${empHtml || '<tr><td colspan="6">Sin datos</td></tr>'}</tbody></table>`;

  const plainTextSummary = `CARL PETERS — Extracto General (${d.from} al ${d.to})\n• Salarios Liquidados: ${fmtGs(d.totalPay)}\n• Pendiente en Curso: ${fmtGs(d.totalPending)} (Norm: ${fmtHMS(d.totalPendingNormSec)} / Ext: ${fmtHMS(d.totalPendingExtSec)})\n• Gastos Manuales: ${fmtGs(d.totalExp)}\nTOTAL GENERAL EMPRESA: ${fmtGs(d.totalAll)}`;
  return {
    title: 'EXTRACTO HISTÓRICO POR PERSONAL Y SECTOR',
    subtitle: `Período ${d.from} al ${d.to}`,
    companyLogo: state.companyLogo,
    bodyHtml,
    plainTextSummary,
    showSignatures: true,
  };
}

function printExtractoReceipt(): void {
  triggerPrintReceipt(buildExtractoReceiptDoc());
}

function downloadExtractoPdf(): void {
  downloadReceiptHtmlForPdf(`Extracto_Empresa_${todayStr()}.html`, buildExtractoReceiptDoc());
  showToast('Extracto descargado listo para guardar como PDF', 'ok');
}

// === RRHH SUB 4: GASTOS MANUALES INMUTABLES ===
async function saveImmutableExpense(): Promise<void> {
  if (!(await ensureCloudAdminSession('cargar gastos manuales'))) return;
  if (!currentUser) return;
  const date = ($<HTMLInputElement>('expDate')?.value || todayStr()).trim();
  const sector = ($<HTMLSelectElement>('expSector')?.value || '').trim().slice(0, SCHEMA_LIMITS.SECTOR_MAX);
  const concept = ($<HTMLInputElement>('expConcept')?.value || '').trim().slice(0, SCHEMA_LIMITS.CONCEPT_MAX);
  const invoice = ($<HTMLInputElement>('expInvoice')?.value || '').trim().slice(0, SCHEMA_LIMITS.INVOICE_MAX);
  const amount = Math.round(Number($<HTMLInputElement>('expAmount')?.value) || 0);

  if (!SCHEMA_LIMITS.DATE_PATTERN.test(date) || !sector || !concept || amount <= 0) {
    showToast('Completa Fecha, Sector, Concepto y un Monto mayor a 0 Gs.', 'err');
    return;
  }

  const ok = await openModal({
    title: 'Confirmar Gasto Inmutable',
    body: `Fecha: ${date} | Sector: ${sector} | Factura: ${invoice || 'S/N'} | Monto: ${fmtGs(amount)}.\n\nUna vez guardado en Firestore, este gasto NO se podrá editar ni borrar.`,
    confirmText: '🔒 Guardar Definitivamente',
    confirmClass: 'btn-pri',
  });
  if (!ok) return;

  const expId = generateDocId('exp');
  try {
    await setDoc(doc(db, 'expenses', expId), {
      date,
      sector,
      concept,
      invoice,
      amount,
      createdByUid: currentUser.uid,
      createdAt: serverTimestamp(),
    });
    const clear = ['expConcept', 'expInvoice', 'expAmount'];
    clear.forEach((id) => {
      const el = $<HTMLInputElement>(id);
      if (el) el.value = '';
    });
    showToast(`🔒 Gasto inmutable de ${fmtGs(amount)} guardado`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `expenses/${expId}`);
    showToast('Error al guardar el gasto en Firestore', 'err');
  }
}

function getFilteredExpenses() {
  const mode = $<HTMLSelectElement>('expFilterMode')?.value || 'month';
  const dayEl = $<HTMLInputElement>('expFilterDay');
  const monthEl = $<HTMLInputElement>('expFilterMonth');
  const yearEl = $<HTMLInputElement>('expFilterYear');
  const fromEl = $<HTMLInputElement>('expFilterFrom');
  const toEl = $<HTMLInputElement>('expFilterTo');
  const sec = $<HTMLSelectElement>('expFilterSector')?.value || 'ALL';

  dayEl?.classList.toggle('hidden', mode !== 'day');
  monthEl?.classList.toggle('hidden', mode !== 'month');
  yearEl?.classList.toggle('hidden', mode !== 'year');
  fromEl?.classList.toggle('hidden', mode !== 'range');
  toEl?.classList.toggle('hidden', mode !== 'range');

  const refDay = dayEl?.value || todayStr();
  const refMonth = monthEl?.value || currentMonthStr();
  const refYear = yearEl?.value || currentYearStr();
  const refFrom = fromEl?.value || `${currentMonthStr()}-01`;
  const refTo = toEl?.value || todayStr();

  const bySec = state.expenses.filter((e) => sec === 'ALL' || e.sector === sec);

  const filtered = bySec.filter((e) => {
    if (mode === 'day') return e.date === refDay;
    if (mode === 'month') return e.date.startsWith(refMonth);
    if (mode === 'year') return e.date.startsWith(refYear);
    return e.date >= refFrom && e.date <= refTo;
  });

  // Always compute automatic Day / Month / Year totals (respecting sector filter!)
  const activeDay = mode === 'day' ? refDay : todayStr();
  const activeMonth = mode === 'month' ? refMonth : activeDay.slice(0, 7);
  const activeYear = mode === 'year' ? refYear : activeMonth.slice(0, 4);

  let totDay = 0;
  let totMonth = 0;
  let totYear = 0;
  for (const e of bySec) {
    if (e.date === activeDay) totDay += e.amount;
    if (e.date.startsWith(activeMonth)) totMonth += e.amount;
    if (e.date.startsWith(activeYear)) totYear += e.amount;
  }

  return { mode, sec, filtered, totDay, totMonth, totYear, activeDay, activeMonth, activeYear };
}

function renderExpenses(): void {
  const d = getFilteredExpenses();
  const body = $('expBody');
  if (body) {
    body.innerHTML = d.filtered.length
      ? d.filtered
          .map(
            (e) => `<tr>
          <td>${escapeHtml(e.date)}</td>
          <td><strong>${escapeHtml(e.sector)}</strong></td>
          <td>${escapeHtml(e.concept)}</td>
          <td><code>${escapeHtml(e.invoice || 'S/N')}</code></td>
          <td><strong>${fmtGs(e.amount)}</strong></td>
          <td><span class="pill-lock">🔒 Inmutable</span></td>
        </tr>`
          )
          .join('')
      : `<tr><td colspan="6" style="text-align:center;color:#64748b;padding:14px">Sin gastos registrados en este filtro.</td></tr>`;
  }

  const setTxt = (id: string, val: string) => {
    const el = $(id);
    if (el) el.textContent = val;
  };
  setTxt('expTotDay', fmtGs(d.totDay));
  setTxt('expTotMonth', fmtGs(d.totMonth));
  setTxt('expTotYear', fmtGs(d.totYear));

  const wa = buildWhatsappUrls(buildExpensesReceiptDoc().plainTextSummary);
  const waSup = $<HTMLAnchorElement>('expWaSupport');
  const waAny = $<HTMLAnchorElement>('expWaAny');
  if (waSup) waSup.href = wa.supportUrl;
  if (waAny) waAny.href = wa.anyContactUrl;
}

function buildExpensesReceiptDoc(): ReceiptDocument {
  const d = getFilteredExpenses();
  const rowsHtml = d.filtered
    .map(
      (e) =>
        `<tr><td>${escapeHtml(e.date)}</td><td>${escapeHtml(e.sector)}</td><td>${escapeHtml(e.concept)}</td><td>${escapeHtml(e.invoice || 'S/N')}</td><td style="text-align:right"><strong>${fmtGs(e.amount)}</strong></td></tr>`
    )
    .join('');

  const bodyHtml = `
    <p style="font-size:12px;margin-bottom:8px"><strong>Sector:</strong> ${escapeHtml(d.sec === 'ALL' ? 'Todos' : d.sec)} | <strong>Registros inmutables:</strong> ${d.filtered.length}</p>
    <table>
      <thead><tr><th>Fecha</th><th>Sector</th><th>Concepto</th><th>Factura</th><th style="text-align:right">Monto (Gs.)</th></tr></thead>
      <tbody>${rowsHtml || '<tr><td colspan="5">Sin gastos en este período</td></tr>'}</tbody>
    </table>
    <table style="margin-top:12px">
      <tbody>
        ${fmtGsRow(`Total del Día (${d.activeDay})`, d.totDay)}
        ${fmtGsRow(`Total del Mes (${d.activeMonth})`, d.totMonth)}
        ${fmtGsRow(`Total del Año (${d.activeYear})`, d.totYear, true)}
      </tbody>
    </table>`;

  const plainTextSummary = `CARL PETERS — Reporte de Gastos Inmutables (${d.sec === 'ALL' ? 'Todos los sectores' : d.sec})\n• Total Día (${d.activeDay}): ${fmtGs(d.totDay)}\n• Total Mes (${d.activeMonth}): ${fmtGs(d.totMonth)}\n• Total Año (${d.activeYear}): ${fmtGs(d.totYear)}`;
  return {
    title: 'REPORTE OFICIAL DE GASTOS MANUALES INMUTABLES',
    subtitle: `Sector: ${d.sec === 'ALL' ? 'Todos' : d.sec} • Día ${d.activeDay} / Mes ${d.activeMonth} / Año ${d.activeYear}`,
    companyLogo: state.companyLogo,
    bodyHtml,
    plainTextSummary,
    showSignatures: true,
  };
}

function printExpensesReceipt(): void {
  triggerPrintReceipt(buildExpensesReceiptDoc());
}

function downloadExpensesPdf(): void {
  downloadReceiptHtmlForPdf(`Gastos_Inmutables_${todayStr()}.html`, buildExpensesReceiptDoc());
  showToast('Reporte de gastos descargado listo para PDF', 'ok');
}

// === Admin Tab 4: Calendario & PDF (Edición Inline HH:MM:SS + Agregar Hora + Sync Global) ===
function normalizeTimeInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (/^\d{2}:\d{2}$/.test(candidate)) {
    candidate = `${candidate}:00`;
  }
  if (!/^\d{2}:\d{2}:\d{2}$/.test(candidate)) return null;
  const [h, m, s] = candidate.split(':').map(Number);
  if (h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function refreshPulledSalaryHoursSilently(): void {
  const payEmpId = $<HTMLSelectElement>('payEmp')?.value || '';
  if (!payEmpId) return;
  const emp = state.employees.find((e) => e.id === payEmpId);
  if (!emp) return;

  const lastClosed = emp.lastClosedDate || '';
  const today = todayStr();
  const yesterday = shiftDateStr(today, -1);
  const openMarks = Object.values(state.marks)
    .filter((m) => m.employeeId === emp.id && (!lastClosed || m.date > lastClosed) && m.date <= today)
    .sort((a, b) => a.date.localeCompare(b.date));

  let normalSec = 0;
  let extraSec = 0;
  let daysCount = 0;
  const pulledDates: string[] = [];
  const pulledMarkIds: string[] = [];
  const dayDetails: PayrollDayDetail[] = [];

  for (const mk of openMarks) {
    const hasAnyPunch = Boolean(
      mk.e1 || mk.s2 || mk.e3 || mk.s4 || (mk.extraPunches && mk.extraPunches.length > 0)
    );
    const { workedSec, normSec, extSec } = computeDayHours(
      mk,
      mk.date,
      state.rules,
      mk.date === today || mk.date === yesterday
    );
    if (workedSec > 0 || hasAnyPunch) {
      pulledDates.push(mk.date);
      pulledMarkIds.push(mk.id);
    }
    if (workedSec > 0) {
      daysCount++;
      normalSec += normSec;
      extraSec += extSec;
      dayDetails.push({
        date: mk.date,
        marksSummary: buildMarkCompactSummary(mk),
        normSec,
        extSec,
        normGs: 0,
        extGs: 0,
      });
    }
  }

  const periodStart = openMarks.length
    ? openMarks[0].date
    : lastClosed
      ? shiftDateStr(lastClosed, 1)
      : today;

  // Keep synced ONLY if user has explicitly pulled hours for this employee (never auto-load when pulledSalary.employeeId === '')
  if (pulledSalary.employeeId === emp.id) {
    pulledSalary = {
      employeeId: emp.id,
      periodStart,
      periodEnd: today,
      daysCount,
      normalSec,
      extraSec,
      previousBalance: Math.round(Number(emp.carryOverBalance || 0)),
      pulledDates,
      pulledMarkIds,
      dayDetails,
    };
    const rangeInfo = $('payRangeInfo');
    const periodBadge = $('payPeriodBadge');
    if (rangeInfo) {
      rangeInfo.textContent = lastClosed
        ? `Desde último cierre (${lastClosed}) → ${periodStart} al ${today} • ${daysCount} día(s) con marcaciones`
        : `Sin cierres previos → ${periodStart} al ${today} • ${daysCount} día(s) con marcaciones`;
    }
    if (periodBadge) {
      periodBadge.textContent = daysCount > 0 ? `Planilla Activa (${daysCount} días)` : 'Al día / 0h pendientes';
      periodBadge.className = daysCount > 0 ? 'pill-warn' : 'pill-ok';
    }
  }
}

function syncGlobalMarksDependents(): void {
  refreshPulledSalaryHoursSilently();
  renderHoy();
  recalcSalaryLive();
  recalcLegalLive();
  renderExtractos();
  renderCal();
  renderRanking();
  renderMobShell();
}

function cleanPunchTs(raw?: PunchTimestamps): PunchTimestamps {
  const out: PunchTimestamps = {};
  if (!raw) return out;
  (['e1', 's2', 'e3', 's4'] as BaseMarkSlot[]).forEach((k) => {
    const v = raw[k];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v;
  });
  return out;
}

function cleanExtraPunches(raw?: ExtraPunchPair[]): ExtraPunchPair[] {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw.slice(0, 100).map((p) => {
    const item: ExtraPunchPair = {
      in: typeof p?.in === 'string' ? p.in : '',
      out: typeof p?.out === 'string' ? p.out : '',
    };
    if (typeof p?.inTs === 'number' && Number.isFinite(p.inTs) && p.inTs > 0) item.inTs = p.inTs;
    if (typeof p?.outTs === 'number' && Number.isFinite(p.outTs) && p.outTs > 0) item.outTs = p.outTs;
    return item;
  });
  while (cleaned.length > 0 && !cleaned[cleaned.length - 1].in && !cleaned[cleaned.length - 1].out) {
    cleaned.pop();
  }
  return cleaned;
}

async function saveCalendarMarkSlot(empId: string, dateStr: string, slot: MarkSlot, rawTime: string): Promise<boolean> {
  if (!currentUser || !isCloudAdmin) {
    showToast('Conecta tu cuenta Google Administrador para editar o agregar horas en Firestore', 'err');
    return false;
  }
  const emp = state.employees.find((e) => e.id === empId);
  if (!emp) {
    showToast('Funcionario no encontrado', 'err');
    return false;
  }
  if (!SCHEMA_LIMITS.DATE_PATTERN.test(dateStr)) {
    showToast('Fecha inválida (usa formato AAAA-MM-DD)', 'err');
    return false;
  }
  const normalized = normalizeTimeInput(rawTime);
  if (normalized === null) {
    showToast('Hora inválida. Usa formato HH:MM:SS (ej. 07:30:00)', 'err');
    return false;
  }

  const markId = makeMarkDocId(emp.id, dateStr);
  const existingMark = state.marks[markId];
  const markRef = doc(db, 'marks', markId);

  const nextBase: Record<BaseMarkSlot, string> = {
    e1: existingMark?.e1 || '',
    s2: existingMark?.s2 || '',
    e3: existingMark?.e3 || '',
    s4: existingMark?.s4 || '',
  };
  const nextTs = cleanPunchTs(existingMark?.punchTs);
  const nextExtras = cleanExtraPunches(existingMark?.extraPunches);

  const exInfo = parseExtraSlot(slot);
  if (exInfo) {
    while (nextExtras.length <= exInfo.idx) {
      nextExtras.push({ in: '', out: '' });
    }
    const pair = { ...nextExtras[exInfo.idx] };
    pair[exInfo.field] = normalized;
    if (exInfo.field === 'in') {
      const inMs = normalized ? localDateTimeToMs(dateStr, normalized) : null;
      if (inMs) pair.inTs = inMs;
      else delete pair.inTs;
      if (pair.out) {
        let outMs = localDateTimeToMs(dateStr, pair.out);
        if (outMs && inMs && outMs < inMs) outMs += 86400000;
        if (outMs) pair.outTs = outMs;
      }
    } else {
      let outMs = normalized ? localDateTimeToMs(dateStr, normalized) : null;
      const refInMs = pair.inTs ?? (pair.in ? localDateTimeToMs(dateStr, pair.in) : null);
      if (outMs && refInMs && outMs < refInMs) outMs += 86400000;
      if (outMs) pair.outTs = outMs;
      else delete pair.outTs;
    }
    nextExtras[exInfo.idx] = pair;
  } else {
    const bSlot = slot as BaseMarkSlot;
    nextBase[bSlot] = normalized;
    if (!normalized) {
      delete nextTs[bSlot];
    } else {
      let ms = localDateTimeToMs(dateStr, normalized);
      if (ms && bSlot === 's2' && nextBase.e1) {
        const refIn = nextTs.e1 ?? localDateTimeToMs(dateStr, nextBase.e1);
        if (refIn && ms < refIn) ms += 86400000;
      } else if (ms && bSlot === 's4' && nextBase.e3) {
        const refIn = nextTs.e3 ?? localDateTimeToMs(dateStr, nextBase.e3);
        if (refIn && ms < refIn) ms += 86400000;
      }
      if (ms) nextTs[bSlot] = ms;
    }
  }

  const finalExtras = cleanExtraPunches(nextExtras);

  try {
    if (!existingMark) {
      const nextDoc: AttendanceMarkDoc = {
        id: markId,
        employeeId: emp.id,
        ownerUid: emp.ownerUid || currentUser.uid,
        date: dateStr,
        e1: nextBase.e1,
        s2: nextBase.s2,
        e3: nextBase.e3,
        s4: nextBase.s4,
        punchTs: nextTs,
        extraPunches: finalExtras,
        lat: 0,
        lng: 0,
        hasGps: false,
      };
      await setDoc(markRef, {
        employeeId: nextDoc.employeeId,
        ownerUid: nextDoc.ownerUid,
        date: nextDoc.date,
        e1: nextDoc.e1,
        s2: nextDoc.s2,
        e3: nextDoc.e3,
        s4: nextDoc.s4,
        punchTs: nextTs,
        extraPunches: finalExtras,
        lat: 0,
        lng: 0,
        hasGps: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      state.marks[markId] = nextDoc;
    } else {
      await updateDoc(markRef, {
        e1: nextBase.e1,
        s2: nextBase.s2,
        e3: nextBase.e3,
        s4: nextBase.s4,
        punchTs: nextTs,
        extraPunches: finalExtras,
        updatedAt: serverTimestamp(),
      });
      state.marks[markId] = {
        ...existingMark,
        e1: nextBase.e1,
        s2: nextBase.s2,
        e3: nextBase.e3,
        s4: nextBase.s4,
        punchTs: nextTs,
        extraPunches: finalExtras,
      };
    }

    unmarkClearedMarkId(markId);
    saveLocalCache();
    activeCalEdit = null;
    syncGlobalMarksDependents();
    const slotLabel = getSlotDisplayName(slot);
    showToast(
      normalized
        ? `✓ ${slotLabel} (${dateStr}) guardada: ${normalized} — todo recalculado`
        : `✓ ${slotLabel} (${dateStr}) borrada — todo recalculado`,
      'ok'
    );
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `marks/${markId}`);
    showToast('No se pudo guardar la hora en Firestore', 'err');
    return false;
  }
}

function startInlineCalEdit(empId: string, dateStr: string, slot: MarkSlot): void {
  if (!currentUser || !isCloudAdmin) {
    showToast('Conecta tu cuenta Google Administrador para editar horas', 'err');
    return;
  }
  activeCalEdit = { empId, date: dateStr, slot };
  renderCal();
  window.setTimeout(() => {
    const inp = $<HTMLInputElement>('calInlineTimeInput');
    if (inp) inp.focus();
  }, 20);
}

function cancelInlineCalEdit(): void {
  activeCalEdit = null;
  renderCal();
}

async function commitInlineCalEdit(clearValue = false): Promise<void> {
  if (!activeCalEdit) return;
  const { empId, date, slot } = activeCalEdit;
  const raw = clearValue ? '' : $<HTMLInputElement>('calInlineTimeInput')?.value || '';
  await saveCalendarMarkSlot(empId, date, slot, raw);
}

function openAddHourModal(): void {
  if (!currentUser || !isCloudAdmin) {
    showToast('Conecta tu cuenta Google Administrador para agregar horas', 'err');
    return;
  }
  const modal = $('addHourModal');
  if (!modal) return;
  const empSel = $<HTMLSelectElement>('addHrEmp');
  const calEmpVal = $<HTMLSelectElement>('calEmp')?.value || '';
  if (empSel && calEmpVal && state.employees.some((e) => e.id === calEmpVal)) {
    empSel.value = calEmpVal;
  }
  const dateEl = $<HTMLInputElement>('addHrDate');
  if (dateEl) {
    const calMonth = $<HTMLInputElement>('calMonth')?.value || currentMonthStr();
    const t = todayStr();
    dateEl.value = t.startsWith(calMonth) ? t : `${calMonth}-01`;
  }
  const slotSel = $<HTMLSelectElement>('addHrSlot');
  if (slotSel) {
    const targetEmp = empSel?.value || calEmpVal;
    const maxExtraFound = Object.values(state.marks)
      .filter((m) => !targetEmp || m.employeeId === targetEmp)
      .reduce((mx, m) => Math.max(mx, m.extraPunches?.length || 0), 0);
    const totalPairs = Math.min(50, Math.max(6, maxExtraFound + 2));
    let opts = `
      <option value="e1">1. Ent. 1 (Entrada Mañana)</option>
      <option value="s2">2. Sal. 2 (Salida Almuerzo)</option>
      <option value="e3">3. Ent. 3 (Entrada Tarde)</option>
      <option value="s4">4. Sal. 4 (Salida Final)</option>`;
    for (let i = 0; i < totalPairs; i++) {
      opts += `<option value="ex_${i}_in">${4 + i * 2 + 1}. Entrada Extra ${i + 1}</option>`;
      opts += `<option value="ex_${i}_out">${4 + i * 2 + 2}. Salida Extra ${i + 1}</option>`;
    }
    slotSel.innerHTML = opts;
  }
  const timeEl = $<HTMLInputElement>('addHrTime');
  if (timeEl) timeEl.value = nowTimeStr();
  modal.classList.remove('hidden');
}

function closeAddHourModal(): void {
  $('addHourModal')?.classList.add('hidden');
}

async function saveAddHourModal(event: Event): Promise<void> {
  event.preventDefault();
  const empId = $<HTMLSelectElement>('addHrEmp')?.value || '';
  const dateStr = $<HTMLInputElement>('addHrDate')?.value || '';
  const rawSlot = $<HTMLSelectElement>('addHrSlot')?.value || 'e1';
  const slot: MarkSlot = isValidMarkSlot(rawSlot) ? rawSlot : 'e1';
  const rawTime = $<HTMLInputElement>('addHrTime')?.value || '';

  const ok = await saveCalendarMarkSlot(empId, dateStr, slot, rawTime);
  if (ok) {
    closeAddHourModal();
    // Point calendar selectors to the updated employee/month and expand detail table so user sees it immediately
    const calEmp = $<HTMLSelectElement>('calEmp');
    const calMonth = $<HTMLInputElement>('calMonth');
    const calPer = $<HTMLSelectElement>('calPer');
    if (calEmp && empId) calEmp.value = empId;
    if (calMonth && dateStr.length >= 7) calMonth.value = dateStr.slice(0, 7);
    if (calPer) {
      const dayNum = Number(dateStr.slice(8, 10)) || 1;
      if (calPer.value === '1' && dayNum > 15) calPer.value = '2';
      else if (calPer.value === '2' && dayNum <= 15) calPer.value = '1';
    }
    const wrap = $('calTableWrap');
    const btn = $('calToggleBtn');
    if (wrap && wrap.classList.contains('hidden')) {
      wrap.classList.remove('hidden');
      if (btn) btn.textContent = 'Ocultar detalle de fechas ▲';
    }
    renderCal();
  }
}

function toggleCalDetail(): void {
  const wrap = $('calTableWrap');
  const btn = $('calToggleBtn');
  if (!wrap || !btn) return;
  const hiddenNow = wrap.classList.toggle('hidden');
  btn.textContent = hiddenNow ? 'Ver detalle de fechas ▼' : 'Ocultar detalle de fechas ▲';
}

function renderCal(): void {
  const empId = $<HTMLSelectElement>('calEmp')?.value || '';
  const monthEl = $<HTMLInputElement>('calMonth');
  const per = $<HTMLSelectElement>('calPer')?.value || '1';
  const sumEl = $('calSummary');
  const titleEl = $('calPlanillaTitle');
  const badgeEl = $('calStatusBadge');
  const headRow = $('calHeadRow');
  const body = $('calBody');
  if (!body) return;

  if (monthEl && !monthEl.value) monthEl.value = currentMonthStr();
  const month = monthEl?.value || currentMonthStr();
  const emp = state.employees.find((e) => e.id === empId);

  if (!emp) {
    if (sumEl) sumEl.textContent = 'Selecciona un empleado para ver el reporte.';
    body.innerHTML = '';
    return;
  }

  const dates = getMonthDates(month, per);
  const lastClosed = emp.lastClosedDate || '';
  const today = todayStr();
  const yesterday = shiftDateStr(today, -1);
  const extractedSet = new Set(
    pulledSalary.employeeId === emp.id ? pulledSalary.pulledDates || [] : []
  );

  const isDateZeroed = (d: string): boolean => {
    const closed = Boolean(lastClosed && d <= lastClosed);
    const extracted = !closed && extractedSet.has(d);
    return closed || extracted;
  };

  const hasAnyExtra = dates.some(
    (d) => !isDateZeroed(d) && (state.marks[makeMarkDocId(emp.id, d)]?.extraPunches?.length || 0) > 0
  );

  if (headRow) {
    const extraTh = hasAnyExtra ? `<th style="color:#b45309">Marcas Adic. (5ª+)</th>` : '';
    headRow.innerHTML = `<th>Fecha</th><th>Estado</th><th>Ent. 1</th><th>Sal. 2</th><th>Ent. 3</th><th>Sal. 4</th>${extraTh}<th>Normales</th><th>Extras</th><th>Total</th>`;
  }

  let totNorm = 0;
  let totExt = 0;
  let daysWorked = 0;
  let closedDays = 0;
  let extractedDays = 0;
  let openDays = 0;

  const renderSlotInlineContent = (
    dateStr: string,
    slot: MarkSlot,
    currentVal?: string,
    punchTsMs?: number
  ): string => {
    const isEditing =
      activeCalEdit &&
      activeCalEdit.empId === emp.id &&
      activeCalEdit.date === dateStr &&
      activeCalEdit.slot === slot;

    if (isEditing) {
      const safeVal = currentVal && /^\d{2}:\d{2}:\d{2}$/.test(currentVal) ? currentVal : '';
      return `<span class="cal-inline-edit">
        <input id="calInlineTimeInput" type="time" step="1" value="${escapeHtml(safeVal)}" class="cal-time-in"/>
        <button type="button" class="cal-mini-btn btn-ok" data-cal-save="1" title="Guardar">✓</button>
        <button type="button" class="cal-mini-btn btn-warn" data-cal-clear="1" title="Borrar hora">🗑</button>
        <button type="button" class="cal-mini-btn btn-out" data-cal-cancel="1" title="Cancelar">✕</button>
      </span>`;
    }

    const displayVal = formatTimeWithNextDayTag(currentVal, punchTsMs, dateStr);
    return `<span class="cal-cell">
      <span>${escapeHtml(displayVal)}</span>
      <button type="button" class="cal-edit-ico no-print" data-cal-edit="${escapeHtml(dateStr)}|${slot}" title="Editar ${escapeHtml(getSlotDisplayName(slot))} (HH:MM:SS)">✎</button>
    </span>`;
  };

  const renderSlotCell = (
    dateStr: string,
    slot: MarkSlot,
    currentVal?: string,
    punchTsMs?: number
  ): string => `<td>${renderSlotInlineContent(dateStr, slot, currentVal, punchTsMs)}</td>`;

  const rows = dates.map((d) => {
    const isClosed = Boolean(lastClosed && d <= lastClosed);
    const isExtracted = !isClosed && extractedSet.has(d);
    const isZeroed = isClosed || isExtracted;

    const rawMk = state.marks[makeMarkDocId(emp.id, d)];
    const mk = isZeroed ? undefined : rawMk;
    const { workedSec, normSec, extSec, crossedMidnight } = computeDayHours(
      mk,
      d,
      state.rules,
      d === today || d === yesterday
    );

    if (isClosed) closedDays++;
    else if (isExtracted) extractedDays++;
    else openDays++;

    if (!isZeroed && workedSec > 0) daysWorked++;
    totNorm += normSec;
    totExt += extSec;

    const statusHtml = isClosed
      ? `<span class="pill-blue">✅ Liq.</span>`
      : isExtracted
        ? `<span class="pill-warn">💰 En Pago</span>`
        : `<span class="pill-ok">🟢 Activa</span>`;
    const rowBg = !isZeroed && workedSec > 0 ? '' : ' style="color:#94a3b8"';
    const nightTag = !isZeroed && crossedMidnight ? ' <span title="Turno nocturno cruzó medianoche">🌙</span>' : '';
    const ts = mk?.punchTs || {};
    const extras = Array.isArray(mk?.extraPunches) ? mk.extraPunches : [];

    let extraCellHtml = '';
    if (hasAnyExtra) {
      if (extras.length === 0) {
        extraCellHtml = `<td style="color:#94a3b8">—</td>`;
      } else {
        const chips = extras
          .map((pair, i) => {
            const inSlot: MarkSlot = `ex_${i}_in`;
            const outSlot: MarkSlot = `ex_${i}_out`;
            const inHtml = renderSlotInlineContent(d, inSlot, pair?.in, pair?.inTs);
            const outHtml = renderSlotInlineContent(d, outSlot, pair?.out, pair?.outTs);
            return `<span class="cal-extra-chip"><span class="cal-extra-tag">E${4 + i * 2 + 1}</span>${inHtml}<span style="color:#d97706">/</span><span class="cal-extra-tag">S${4 + i * 2 + 2}</span>${outHtml}</span>`;
          })
          .join('');
        extraCellHtml = `<td><div class="cal-extras-wrap">${chips}</div></td>`;
      }
    }

    return `<tr${rowBg}>
      <td style="white-space:nowrap">${escapeHtml(d)}${nightTag}</td>
      <td>${statusHtml}</td>
      ${renderSlotCell(d, 'e1', mk?.e1, ts.e1)}
      ${renderSlotCell(d, 's2', mk?.s2, ts.s2)}
      ${renderSlotCell(d, 'e3', mk?.e3, ts.e3)}
      ${renderSlotCell(d, 's4', mk?.s4, ts.s4)}
      ${extraCellHtml}
      <td style="white-space:nowrap">${fmtHMS(normSec)}</td>
      <td style="color:#2563eb;font-weight:700;white-space:nowrap">${fmtHMS(extSec)}</td>
      <td style="white-space:nowrap"><strong>${fmtHMS(workedSec)}</strong></td>
    </tr>`;
  });

  const periodLabel = per === '1' ? '1ra Quincena (1–15)' : per === '2' ? '2da Quincena (16–Fin)' : 'Mes Completo';
  if (titleEl) titleEl.textContent = `${emp.name} — ${month} • ${periodLabel}`;

  if (badgeEl) {
    if (extractedDays > 0) {
      badgeEl.className = 'pill-warn';
      badgeEl.textContent = `💰 HORAS EXTRAÍDAS A PAGO DE SALARIO (${extractedDays} día${extractedDays === 1 ? '' : 's'} en 0h)`;
    } else if (closedDays === dates.length) {
      badgeEl.className = 'pill-blue';
      badgeEl.textContent = `✅ CERRADA / LIQUIDADA (hasta ${lastClosed})`;
    } else if (closedDays > 0 && openDays > 0) {
      badgeEl.className = 'pill-warn';
      badgeEl.textContent = `🟡 PARCIAL (Cerrada hasta ${lastClosed} • Nueva Planilla Activa)`;
    } else {
      badgeEl.className = 'pill-ok';
      badgeEl.textContent = '🟢 PLANILLA ACTIVA ACTUAL';
    }
  }

  if (sumEl) {
    sumEl.innerHTML = `C.I. ${escapeHtml(emp.ci)} • ${escapeHtml(emp.sector)} | Días trabajados: <strong>${daysWorked}</strong> | Normales: <strong>${fmtHMS(totNorm)}</strong> | Extras: <strong style="color:#2563eb">${fmtHMS(totExt)}</strong> | Total: <strong style="color:#16a34a">${fmtHMS(totNorm + totExt)}</strong>`;
  }
  body.innerHTML = rows.join('');

  body.querySelectorAll<HTMLButtonElement>('[data-cal-edit]').forEach((btn) => {
    btn.onclick = () => {
      const [dateStr, slot] = (btn.dataset.calEdit || '').split('|');
      if (dateStr && slot && isValidMarkSlot(slot)) {
        startInlineCalEdit(emp.id, dateStr, slot);
      }
    };
  });

  const inlineInput = $<HTMLInputElement>('calInlineTimeInput');
  if (inlineInput) {
    inlineInput.onkeydown = (ev: KeyboardEvent) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void commitInlineCalEdit(false);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        cancelInlineCalEdit();
      }
    };
  }
  const saveBtn = body.querySelector<HTMLButtonElement>('[data-cal-save]');
  if (saveBtn) saveBtn.onclick = () => void commitInlineCalEdit(false);
  const clearBtn = body.querySelector<HTMLButtonElement>('[data-cal-clear]');
  if (clearBtn) clearBtn.onclick = () => void commitInlineCalEdit(true);
  const cancelBtn = body.querySelector<HTMLButtonElement>('[data-cal-cancel]');
  if (cancelBtn) cancelBtn.onclick = () => cancelInlineCalEdit();
}

// === Admin Tab 5: GPS Map (Google Satélite maxNativeZoom 18 / maxZoom 21 + Street View 360° Pegman + Tooltips) ===
let streetViewMode = false;
let mapPegmanBtnEl: HTMLButtonElement | null = null;

const PEGMAN_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="4.2" r="2.7"/><path d="M9.5 8.2h5c1.1 0 2 .9 2 2v4.3h-1.8v6.3h-2.1v-4.2h-1.2v4.2H9.3v-6.3H7.5v-4.3c0-1.1.9-2 2-2z"/></svg>`;

function buildGoogleStreetViewUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lng.toFixed(6)}`;
}

function buildGoogleStreetViewEmbedUrl(lat: number, lng: number): string {
  return `https://maps.google.com/maps?q=&layer=c&cbll=${lat.toFixed(6)},${lng.toFixed(6)}&cbp=11,0,0,0,0&output=svembed`;
}

function buildStreetViewPopupActions(lat: number, lng: number, label: string): string {
  const safeLat = Number(lat).toFixed(6);
  const safeLng = Number(lng).toFixed(6);
  const safeLabel = escapeHtml(label).replace(/'/g, '&#39;');
  const directUrl = buildGoogleStreetViewUrl(lat, lng);
  return `<div class="sv-popup-actions">
    <button type="button" class="sv-popup-btn" onclick="openStreetView(${safeLat}, ${safeLng}, '${safeLabel}')">${PEGMAN_SVG}<span>Vista de Calle 360°</span></button>
    <a class="sv-popup-btn" style="background:#fff;border-color:#cbd5e1" href="${directUrl}" target="_blank" rel="noopener noreferrer">↗ Google Maps</a>
  </div>`;
}

function syncStreetViewUi(): void {
  const barBtn = $('btnStreetView');
  const banner = $('gpsSvBanner');
  const mapEl = $('gpsMap');
  if (barBtn) barBtn.classList.toggle('active', streetViewMode);
  if (mapPegmanBtnEl) mapPegmanBtnEl.classList.toggle('active', streetViewMode);
  if (banner) banner.classList.toggle('hidden', !streetViewMode);
  if (mapEl) mapEl.classList.toggle('sv-cursor', streetViewMode);
}

function toggleStreetViewMode(force?: boolean): void {
  initGpsMapIfNeeded();
  streetViewMode = typeof force === 'boolean' ? force : !streetViewMode;
  syncStreetViewUi();
  if (streetViewMode) {
    showToast('🟡 Vista de Calle activa: haz clic en cualquier punto del mapa o marcador para ver 360°', 'info');
  }
}

function openStreetView(lat: number, lng: number, label = 'Ubicación seleccionada'): void {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    showToast('Coordenadas inválidas para Street View', 'err');
    return;
  }
  const modal = $('streetViewModal');
  const titleEl = $('svModalTitle');
  const coordsEl = $('svModalCoords');
  const extLink = $<HTMLAnchorElement>('svExtLink');
  const iframe = $<HTMLIFrameElement>('svIframe');
  if (!modal) return;

  if (titleEl) titleEl.textContent = `Vista de Calle 360° — ${label}`;
  if (coordsEl) coordsEl.textContent = `Coordenadas: ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  if (extLink) extLink.href = buildGoogleStreetViewUrl(lat, lng);
  if (iframe) iframe.src = buildGoogleStreetViewEmbedUrl(lat, lng);
  modal.classList.remove('hidden');
}

function openStreetViewAtMapCenter(): void {
  initGpsMapIfNeeded();
  if (!map) return;
  const c = map.getCenter();
  openStreetView(c.lat, c.lng, 'Centro actual del mapa');
}

function closeStreetViewModal(): void {
  const modal = $('streetViewModal');
  const iframe = $<HTMLIFrameElement>('svIframe');
  if (modal) modal.classList.add('hidden');
  if (iframe) iframe.src = 'about:blank';
}

function initGpsMapIfNeeded(): void {
  if (map) return;
  const container = $('gpsMap');
  if (!container) return;

  map = L.map(container, { zoomControl: true, maxZoom: 21 }).setView([-25.2637, -57.5759], 12);

  // Google Satellite Hybrid (lyrs=y) with maxNativeZoom 18 & maxZoom 21 prevents gray tiles on deep zoom in Paraguay
  const googleSatHybrid = L.tileLayer(
    'https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
    {
      subdomains: ['0', '1', '2', '3'],
      attribution: 'Google Satélite',
      maxNativeZoom: 18,
      maxZoom: 21,
    }
  );
  satGrp = L.layerGroup([googleSatHybrid]);

  osmLay = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap',
    maxNativeZoom: 18,
    maxZoom: 21,
  });

  satGrp.addTo(map);
  mkLay = L.layerGroup().addTo(map);

  // Floating yellow Pegman control directly on the map
  const PegmanControl = L.Control.extend({
    options: { position: 'topright' as L.ControlPosition },
    onAdd(): HTMLElement {
      const wrap = L.DomUtil.create('div', 'leaflet-bar');
      wrap.style.border = 'none';
      wrap.style.boxShadow = 'none';
      const btn = L.DomUtil.create('button', 'sv-map-ctrl', wrap) as HTMLButtonElement;
      btn.type = 'button';
      btn.title = 'Vista de Calle 360° (Google Street View)';
      btn.innerHTML = `<span style="display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:6px;background:#facc15;color:#0f172a;border:1px solid #ca8a04">${PEGMAN_SVG}</span><span>Vista de Calle</span>`;
      L.DomEvent.disableClickPropagation(btn);
      L.DomEvent.on(btn, 'click', () => {
        toggleStreetViewMode();
      });
      mapPegmanBtnEl = btn;
      return wrap;
    },
  });
  new PegmanControl().addTo(map);

  map.on('click', (ev: L.LeafletMouseEvent) => {
    if (!streetViewMode) return;
    openStreetView(ev.latlng.lat, ev.latlng.lng, 'Punto del mapa');
  });

  syncStreetViewUi();
}

function setMapLayer(layer: MapLayerMode): void {
  initGpsMapIfNeeded();
  if (!map || !satGrp || !osmLay) return;
  if (layer === 'sat') {
    if (map.hasLayer(osmLay)) map.removeLayer(osmLay);
    if (!map.hasLayer(satGrp)) satGrp.addTo(map);
  } else {
    if (map.hasLayer(satGrp)) map.removeLayer(satGrp);
    if (!map.hasLayer(osmLay)) osmLay.addTo(map);
  }
  const satBtn = $('btnLayerSat');
  const osmBtn = $('btnLayerOsm');
  if (satBtn) satBtn.className = layer === 'sat' ? 'btn btn-pri' : 'btn btn-dark';
  if (osmBtn) osmBtn.className = layer === 'osm' ? 'btn btn-pri' : 'btn btn-dark';
}

function setGpsMode(mode: GpsMode): void {
  gpsMode = mode;
  const mLive = $('mLive');
  const mHist = $('mHist');
  if (mLive) mLive.className = mode === 'live' ? 'btn btn-pri' : 'btn btn-dark';
  if (mHist) mHist.className = mode === 'hist' ? 'btn btn-pri' : 'btn btn-dark';
  void refreshGps(true);
}

async function refreshGps(autoCenter: boolean): Promise<void> {
  initGpsMapIfNeeded();
  if (!map || !mkLay) return;

  mkLay.clearLayers();
  if (poly) {
    map.removeLayer(poly);
    poly = null;
  }

  const selEmp = $<HTMLSelectElement>('gpsEmp')?.value || 'ALL';
  const dateEl = $<HTMLInputElement>('gpsDate');
  if (dateEl && !dateEl.value) dateEl.value = todayStr();
  const selDate = dateEl?.value || todayStr();
  const bounds: L.LatLngExpression[] = [];

  if (gpsMode === 'live') {
    const entries = Object.values(state.gpsLive).filter((g) => selEmp === 'ALL' || g.employeeId === selEmp);

    for (const g of entries) {
      const marker = L.circleMarker([g.lat, g.lng], {
        radius: 9,
        color: '#ffffff',
        weight: 2,
        fillColor: '#2563eb',
        fillOpacity: 0.95,
      });
      marker.bindTooltip(`${escapeHtml(g.empName)} • ${escapeHtml(g.sector)} • ${escapeHtml(g.time)}`, {
        permanent: true,
        direction: 'top',
        offset: [0, -10],
        className: 'cp-gps-tip',
      });
      marker.bindPopup(
        `<strong>${escapeHtml(g.empName)}</strong><br/>Sector: ${escapeHtml(g.sector)}<br/>Fecha: ${escapeHtml(g.date)} ${escapeHtml(g.time)}<br/>Precisión: ±${Math.round(g.accuracy)}m${buildStreetViewPopupActions(g.lat, g.lng, `${g.empName} (${g.sector})`)}`
      );
      marker.on('click', () => {
        if (streetViewMode) {
          openStreetView(g.lat, g.lng, `${g.empName} (${g.sector})`);
        }
      });
      marker.addTo(mkLay);
      bounds.push([g.lat, g.lng]);
    }
  } else {
    if (!currentUser) return;
    const targets = selEmp === 'ALL' ? state.employees : state.employees.filter((e) => e.id === selEmp);

    for (const emp of targets) {
      const histId = makeMarkDocId(emp.id, selDate);
      try {
        const snap = await getDoc(doc(db, 'gpsHistory', histId));
        if (!snap.exists()) continue;
        const data = snap.data() as Omit<GpsHistoryDoc, 'id'>;
        const pts = Array.isArray(data.points) ? data.points : [];
        if (!pts.length) continue;

        const latlngs: L.LatLngExpression[] = pts.map((p) => [p.lat, p.lng]);
        poly = L.polyline(latlngs, { color: '#38bdf8', weight: 4 }).addTo(map);
        latlngs.forEach((ll) => bounds.push(ll));

        const first = pts[0];
        const last = pts[pts.length - 1];
        const startMk = L.circleMarker([first.lat, first.lng], {
          radius: 7,
          color: '#fff',
          weight: 2,
          fillColor: '#16a34a',
          fillOpacity: 0.95,
        })
          .bindTooltip(`Inicio • ${escapeHtml(emp.name)} • ${escapeHtml(first.t)}`, {
            permanent: true,
            direction: 'bottom',
            offset: [0, 8],
            className: 'cp-gps-tip',
          })
          .bindPopup(
            `<strong>Inicio • ${escapeHtml(emp.name)}</strong><br/>${escapeHtml(first.t)}${buildStreetViewPopupActions(first.lat, first.lng, `Inicio • ${emp.name}`)}`
          );
        startMk.on('click', () => {
          if (streetViewMode) openStreetView(first.lat, first.lng, `Inicio • ${emp.name}`);
        });
        startMk.addTo(mkLay);

        const endMk = L.circleMarker([last.lat, last.lng], {
          radius: 8,
          color: '#fff',
          weight: 2,
          fillColor: '#dc2626',
          fillOpacity: 0.95,
        })
          .bindTooltip(`${escapeHtml(emp.name)} • ${escapeHtml(emp.sector)} • ${escapeHtml(last.t)}`, {
            permanent: true,
            direction: 'top',
            offset: [0, -10],
            className: 'cp-gps-tip',
          })
          .bindPopup(
            `<strong>Último • ${escapeHtml(emp.name)}</strong><br/>${escapeHtml(last.t)} (${pts.length} pts)${buildStreetViewPopupActions(last.lat, last.lng, `Último • ${emp.name}`)}`
          );
        endMk.on('click', () => {
          if (streetViewMode) openStreetView(last.lat, last.lng, `Último • ${emp.name}`);
        });
        endMk.addTo(mkLay);
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, `gpsHistory/${histId}`);
      }
    }
  }

  if (bounds.length && (autoCenter || !centeredOnce)) {
    if (bounds.length === 1) {
      map.setView(bounds[0], 17, { animate: true });
    } else {
      map.fitBounds(L.latLngBounds(bounds), { padding: [44, 44], maxZoom: 18 });
    }
    centeredOnce = true;
  }
}

function centerGps(): void {
  centeredOnce = false;
  void refreshGps(true);
}

// === Admin Tab 6: Config & Logo ===
async function uploadLogo(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;

  if (!currentUser || !isCloudAdmin) {
    showToast('Inicia sesión con Google Admin para actualizar el logo en Firestore', 'err');
    input.value = '';
    return;
  }

  try {
    showToast('Procesando y subiendo logo a Firestore...', 'info');
    const dataUrl = await compressImageToDataUrl(file);
    state.companyLogo = dataUrl;
    applyBrandingAndRules();
    saveLocalCache();

    await setDoc(doc(db, 'settings', 'company'), {
      companyLogo: dataUrl,
      wd: state.rules.wd,
      sat: state.rules.sat,
      sectors: getAllSectors().slice(0, SCHEMA_LIMITS.SECTORS_MAX),
      updatedAt: serverTimestamp(),
    });
    showToast('✓ Logo actualizado en vivo en Firestore', 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'settings/company');
    showToast(`No se pudo subir el logo: ${error instanceof Error ? error.message : 'error'}`, 'err');
  } finally {
    input.value = '';
  }
}

async function clearLogo(): Promise<void> {
  if (!currentUser || !isCloudAdmin) {
    showToast('Solo Admin conectado con Google puede cambiar el logo', 'err');
    return;
  }
  try {
    state.companyLogo = '';
    applyBrandingAndRules();
    saveLocalCache();
    await setDoc(doc(db, 'settings', 'company'), {
      companyLogo: '',
      wd: state.rules.wd,
      sat: state.rules.sat,
      sectors: getAllSectors().slice(0, SCHEMA_LIMITS.SECTORS_MAX),
      updatedAt: serverTimestamp(),
    });
    showToast('✓ Logo restaurado al predeterminado en toda la app', 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'settings/company');
    showToast('Error al restaurar el logo', 'err');
  }
}

async function saveRules(): Promise<void> {
  if (!currentUser || !isCloudAdmin) {
    showToast('Conecta Google Admin para guardar reglas en Firestore', 'err');
    return;
  }
  const wd = Math.min(24, Math.max(1, Number($<HTMLInputElement>('cfgWd')?.value) || 8));
  const sat = Math.min(24, Math.max(0, Number($<HTMLInputElement>('cfgSat')?.value) || 8));
  try {
    await setDoc(doc(db, 'settings', 'company'), {
      companyLogo: state.companyLogo || '',
      wd,
      sat,
      sectors: getAllSectors().slice(0, SCHEMA_LIMITS.SECTORS_MAX),
      updatedAt: serverTimestamp(),
    });
    showToast(`Reglas guardadas (Lun–Vie ${wd}h, Sáb ${sat}h)`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'settings/company');
    showToast('Error al guardar reglas', 'err');
  }
}

async function wipeAllData(): Promise<void> {
  if (!currentUser || !isCloudAdmin) {
    showToast('Solo el Administrador conectado con Google puede reiniciar la base', 'err');
    return;
  }
  const confirmed = await openModal({
    title: 'Reiniciar Base de Datos',
    body: 'Esto eliminará empleados, marcaciones, liquidaciones y registros GPS (los gastos inmutables permanecen protegidos). Escribe BORRAR para confirmar.',
    inputLabel: 'Confirmación',
    inputPlaceholder: 'BORRAR',
    confirmText: 'Reiniciar Base',
    confirmClass: 'btn-err',
  });
  if (confirmed !== 'BORRAR') {
    if (confirmed !== null) showToast('Confirmación cancelada', 'info');
    return;
  }

  const colNames = ['marks', 'gpsLive', 'gpsHistory', 'payrolls', 'employees'];
  try {
    for (const cName of colNames) {
      const snap = await getDocs(collection(db, cName));
      await Promise.all(snap.docs.map((d) => deleteDoc(doc(db, cName, d.id))));
    }
    sessionStorage.removeItem(MOB_KEY);
    localStorage.removeItem(MOB_KEY);
    localStorage.removeItem(MOB_REMEMBERED_KEY);
    localStorage.removeItem(CACHE_KEY);
    stopGpsLoop();
    showToast('Base de datos reiniciada (gastos inmutables intactos)', 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, 'wipeAllData');
    showToast('Error al limpiar la base de datos', 'err');
  }
}

// === Admin Tab 6: Ranking & Gráficas ===
function setRankingMode(mode: RankingMode): void {
  rankMode = mode;
  const empChk = $<HTMLInputElement>('rankModeEmp');
  const secChk = $<HTMLInputElement>('rankModeSec');
  if (empChk) empChk.checked = mode === 'emp';
  if (secChk) secChk.checked = mode === 'sector';
  $('rankModeEmpLbl')?.classList.toggle('active', mode === 'emp');
  $('rankModeSecLbl')?.classList.toggle('active', mode === 'sector');
  renderRanking();
}

function setRankingDateFilter(filter: RankingDateFilter): void {
  rankDateFilter = filter;
  const setBtn = (id: string, active: boolean) => {
    const b = $(id);
    if (b) b.className = active ? 'btn btn-pri btn-sm' : 'btn btn-out btn-sm';
  };
  setBtn('rankFiltRangeBtn', filter === 'range');
  setBtn('rankFiltMonthBtn', filter === 'month');
  setBtn('rankFiltYearBtn', filter === 'year');

  $('rankFromWrap')?.classList.toggle('hidden', filter !== 'range');
  $('rankToWrap')?.classList.toggle('hidden', filter !== 'range');
  $('rankMonthWrap')?.classList.toggle('hidden', filter !== 'month');
  $('rankYearWrap')?.classList.toggle('hidden', filter !== 'year');
  renderRanking();
}

function toggleAllRankingSelection(): void {
  const universe = buildRankingUniverse(
    state,
    DEFAULT_SECTORS,
    rankMode,
    resolveRankingDateRange(
      rankDateFilter,
      $<HTMLInputElement>('rankFrom')?.value || '',
      $<HTMLInputElement>('rankTo')?.value || '',
      $<HTMLInputElement>('rankMonth')?.value || '',
      $<HTMLInputElement>('rankYear')?.value || ''
    ).from,
    resolveRankingDateRange(
      rankDateFilter,
      $<HTMLInputElement>('rankFrom')?.value || '',
      $<HTMLInputElement>('rankTo')?.value || '',
      $<HTMLInputElement>('rankMonth')?.value || '',
      $<HTMLInputElement>('rankYear')?.value || ''
    ).to,
    $<HTMLInputElement>('rankIncludeOpen')?.checked ?? true
  );
  const selSet = rankSelectedByMode[rankMode];
  const allChecked = universe.length > 0 && universe.every((it) => selSet.has(it.key));
  if (allChecked) {
    selSet.clear();
  } else {
    universe.forEach((it) => selSet.add(it.key));
  }
  renderRanking();
}

function renderRanking(): void {
  const pickList = $('rankPickList');
  const chartHost = $('rankChartHost');
  const tableBody = $('rankTableBody');
  if (!pickList || !chartHost || !tableBody) return;

  const range = resolveRankingDateRange(
    rankDateFilter,
    $<HTMLInputElement>('rankFrom')?.value || '',
    $<HTMLInputElement>('rankTo')?.value || '',
    $<HTMLInputElement>('rankMonth')?.value || '',
    $<HTMLInputElement>('rankYear')?.value || ''
  );
  const includeOpen = $<HTMLInputElement>('rankIncludeOpen')?.checked ?? true;
  const universe = buildRankingUniverse(state, DEFAULT_SECTORS, rankMode, range.from, range.to, includeOpen);

  const selSet = rankSelectedByMode[rankMode];
  const knownSet = rankKnownByMode[rankMode];

  // Auto-select any newly discovered employees/sectors on first load
  for (const it of universe) {
    if (!knownSet.has(it.key)) {
      knownSet.add(it.key);
      selSet.add(it.key);
    }
  }
  // Prune stale keys no longer in universe
  const validKeys = new Set(universe.map((it) => it.key));
  for (const k of Array.from(selSet)) {
    if (!validKeys.has(k)) selSet.delete(k);
  }

  // Render left panel checkboxes
  pickList.innerHTML = universe.length
    ? universe
        .map((it) => {
          const checked = selSet.has(it.key);
          const display =
            rankMode === 'emp'
              ? `${escapeHtml(it.label)} <span style="color:#64748b;font-weight:500">(${escapeHtml(it.subLabel)})</span>`
              : `${escapeHtml(it.label)}`;
          return `<label class="rank-pick-item">
            <input type="checkbox" data-rank-key="${escapeHtml(it.key)}" ${checked ? 'checked' : ''}/>
            <span class="rank-dot" style="background:${it.color};margin-right:2px"></span>
            <span style="min-width:0;flex:1">${display}</span>
          </label>`;
        })
        .join('')
    : `<div style="color:#64748b;font-size:12px;text-align:center;padding:16px">No hay ${rankMode === 'emp' ? 'empleados' : 'sectores'} registrados aún.</div>`;

  pickList.querySelectorAll<HTMLInputElement>('input[data-rank-key]').forEach((chk) => {
    chk.onchange = () => {
      const k = chk.dataset.rankKey || '';
      if (!k) return;
      if (chk.checked) selSet.add(k);
      else selSet.delete(k);
      renderRanking();
    };
  });

  const selectedItems = universe.filter((it) => selSet.has(it.key));
  const sorted = sortRankingItems(selectedItems);
  lastRankingSorted = sorted;
  lastRankingPeriodLabel = range.periodLabel;

  const selCountEl = $('rankSelCount');
  if (selCountEl) selCountEl.textContent = `${selectedItems.length} / ${universe.length}`;

  const toggleBtn = $('rankToggleAllBtn');
  if (toggleBtn) {
    const allChecked = universe.length > 0 && selectedItems.length === universe.length;
    toggleBtn.textContent = allChecked ? 'Desmarcar Todos' : 'Marcar Todos';
  }

  const periodEl = $('rankPeriodSummary');
  if (periodEl) {
    periodEl.textContent = `Período: ${range.periodLabel} • Modo: ${rankMode === 'emp' ? 'Por Empleado' : 'Por Sector'}`;
  }

  const nameHead = $('rankNameColHead');
  if (nameHead) nameHead.textContent = rankMode === 'emp' ? 'Empleado (Sector)' : 'Sector';

  const chartMeta = $('rankChartMeta');
  if (chartMeta) {
    const totalGs = sorted.reduce((acc, it) => acc + it.total, 0);
    chartMeta.textContent = `${sorted.length} seleccionados • Total: ${fmtGs(totalGs)}`;
  }

  const tableBadge = $('rankTableBadge');
  if (tableBadge) {
    tableBadge.textContent = sorted.length ? `#1: ${sorted[0].label}` : 'Sin selección';
  }

  chartHost.innerHTML = renderBarChartHtml(sorted);
  tableBody.innerHTML = renderRankingTableRows(sorted, rankMode);

  const recDoc = buildRankingReceiptDoc(sorted, rankMode, range.periodLabel, state.companyLogo);
  const wa = buildWhatsappUrls(recDoc.plainTextSummary);
  const waSup = $<HTMLAnchorElement>('rankWaSupport');
  const waAny = $<HTMLAnchorElement>('rankWaAny');
  if (waSup) waSup.href = wa.supportUrl;
  if (waAny) waAny.href = wa.anyContactUrl;
}

function printRankingReceipt(): void {
  const docObj = buildRankingReceiptDoc(lastRankingSorted, rankMode, lastRankingPeriodLabel || todayStr(), state.companyLogo);
  triggerPrintReceipt(docObj);
}

function downloadRankingPdf(): void {
  const docObj = buildRankingReceiptDoc(lastRankingSorted, rankMode, lastRankingPeriodLabel || todayStr(), state.companyLogo);
  downloadReceiptHtmlForPdf(`CARL-PETERS-Ranking-${rankMode}-${todayStr()}.html`, docObj);
  showToast('Reporte Ranking listo (ábrelo para guardar en PDF)', 'ok');
}

// === Mobile Auth, Remembered User (Quick PIN), Cloud Memory & C.I. PIN Recovery ===
function loadRememberedMobUser(): RememberedMobUser | null {
  try {
    const raw = localStorage.getItem(MOB_REMEMBERED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RememberedMobUser>;
    if (parsed && typeof parsed.name === 'string' && parsed.name && typeof parsed.ci === 'string') {
      return {
        employeeId: typeof parsed.employeeId === 'string' ? parsed.employeeId : '',
        name: parsed.name,
        ci: parsed.ci,
        sector: typeof parsed.sector === 'string' ? parsed.sector : 'General',
      };
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

function saveRememberedMobUser(user: RememberedMobUser): void {
  try {
    localStorage.setItem(MOB_REMEMBERED_KEY, JSON.stringify(user));
  } catch {
    // ignore
  }
}

function clearRememberedMobUser(): void {
  localStorage.removeItem(MOB_REMEMBERED_KEY);
  sessionStorage.removeItem(MOB_KEY);
  localStorage.removeItem(MOB_KEY);
  const lId = $<HTMLInputElement>('lId');
  const lPin = $<HTMLInputElement>('lPin');
  if (lId) lId.value = '';
  if (lPin) lPin.value = '';
  setAuthTab('login');
  renderRememberedMobAuthUI();
  showToast('Ingresa con otro usuario o regístrate', 'info');
}

function renderRememberedMobAuthUI(): void {
  let remembered = loadRememberedMobUser();
  // Keep remembered name/sector synced with Firestore if present
  if (remembered) {
    const liveEmp =
      state.employees.find((e) => e.id === remembered!.employeeId) ||
      state.employees.find((e) => normalizeCi(e.ci) === normalizeCi(remembered!.ci));
    if (liveEmp) {
      if (
        liveEmp.id !== remembered.employeeId ||
        liveEmp.name !== remembered.name ||
        liveEmp.ci !== remembered.ci ||
        liveEmp.sector !== remembered.sector
      ) {
        remembered = {
          employeeId: liveEmp.id,
          name: liveEmp.name,
          ci: liveEmp.ci,
          sector: liveEmp.sector,
        };
        saveRememberedMobUser(remembered);
      }
    }
  }

  const box = $('mobRememberedBox');
  const tabs = $('mobAuthTabs');
  const idWrap = $('lIdWrap');
  const idInput = $<HTMLInputElement>('lId');
  const switchBtn = $('mobSwitchUserBtn');
  const nameEl = $('mobRemName');
  const metaEl = $('mobRemMeta');
  const avEl = $('mobRemAvatar');

  if (remembered) {
    if (box) box.classList.remove('hidden');
    if (tabs) tabs.classList.add('hidden');
    if (idWrap) idWrap.classList.add('hidden');
    if (idInput) {
      idInput.required = false;
      idInput.value = remembered.ci || remembered.name;
    }
    if (switchBtn) switchBtn.classList.remove('hidden');
    if (nameEl) nameEl.textContent = remembered.name;
    if (metaEl) metaEl.textContent = `C.I. ${remembered.ci} • ${remembered.sector}`;
    if (avEl) {
      const initials = remembered.name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0].toUpperCase())
        .join('');
      avEl.textContent = initials || 'CP';
    }
    // Always show login form in Quick-PIN mode
    $('fLogin')?.classList.remove('hidden');
    $('fReg')?.classList.add('hidden');
  } else {
    if (box) box.classList.add('hidden');
    if (tabs) tabs.classList.remove('hidden');
    if (idWrap) idWrap.classList.remove('hidden');
    if (idInput) idInput.required = true;
    if (switchBtn) switchBtn.classList.add('hidden');
  }
}

function setAuthTab(tab: AuthTab): void {
  $('tLog')?.classList.toggle('active', tab === 'login');
  $('tReg')?.classList.toggle('active', tab === 'reg');
  $('fLogin')?.classList.toggle('hidden', tab !== 'login');
  $('fReg')?.classList.toggle('hidden', tab !== 'reg');
}

function getActiveMobEmployee(): EmployeeDoc | null {
  const id = localStorage.getItem(MOB_KEY) || sessionStorage.getItem(MOB_KEY);
  if (!id) return null;
  return state.employees.find((e) => e.id === id) || null;
}

async function mobLogin(event: Event): Promise<void> {
  event.preventDefault();
  if (!currentUser || !currentUser.emailVerified) {
    showToast('Primero conecta tu cuenta Google', 'err');
    return;
  }

  const remembered = loadRememberedMobUser();
  const rawId = remembered ? remembered.ci || remembered.name : ($<HTMLInputElement>('lId')?.value || '').trim();
  const pin = ($<HTMLInputElement>('lPin')?.value || '').trim();
  const needle = rawId.toLowerCase();
  const needleCi = normalizeCi(rawId);

  const emp =
    (remembered?.employeeId ? state.employees.find((e) => e.id === remembered.employeeId) : undefined) ||
    state.employees.find(
      (e) =>
        e.name.toLowerCase() === needle ||
        (needleCi && normalizeCi(e.ci) === needleCi) ||
        (needle && e.name.toLowerCase().includes(needle))
    );

  if (!emp) {
    showToast('Funcionario no encontrado. Si cambiaste de celular, usa "¿Olvidaste tu PIN o cambiaste de celular?".', 'err');
    return;
  }

  const isMaster = pin === MASTER_PIN && isCloudAdmin;
  if (emp.pin !== pin && !isMaster) {
    showToast('PIN incorrecto', 'err');
    return;
  }

  if (!isCloudAdmin && emp.ownerUid !== currentUser.uid && emp.email === currentUser.email) {
    try {
      await updateDoc(doc(db, 'employees', emp.id), {
        ownerUid: currentUser.uid,
        pinResetEnabled: false,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `employees/${emp.id}`);
    }
  }

  saveRememberedMobUser({
    employeeId: emp.id,
    name: emp.name,
    ci: emp.ci,
    sector: emp.sector,
  });
  localStorage.setItem(MOB_KEY, emp.id);
  sessionStorage.setItem(MOB_KEY, emp.id);
  const pinInput = $<HTMLInputElement>('lPin');
  if (pinInput) pinInput.value = '';
  renderMobShell();
  startGpsLoop();
  showToast(`Bienvenido, ${emp.name}`, 'ok');
}

function setMobRegIps(hasIps: boolean): void {
  mobRegHasIps = hasIps;
  const btnCon = $('rBtnConIps');
  const btnSin = $('rBtnSinIps');
  if (btnCon) btnCon.className = hasIps ? 'ips-touch-btn active-con' : 'ips-touch-btn';
  if (btnSin) btnSin.className = hasIps ? 'ips-touch-btn' : 'ips-touch-btn active-sin';
}

async function mobRegister(event: Event): Promise<void> {
  event.preventDefault();
  if (!currentUser || !currentUser.emailVerified) {
    showToast('Primero conecta tu cuenta Google', 'err');
    return;
  }
  const name = ($<HTMLInputElement>('rName')?.value || '').trim().slice(0, SCHEMA_LIMITS.NAME_MAX);
  const ci = ($<HTMLInputElement>('rCi')?.value || '').trim().slice(0, SCHEMA_LIMITS.CI_MAX);
  const sector = (($<HTMLInputElement>('rSec')?.value || '').trim() || 'Ganado').slice(0, SCHEMA_LIMITS.SECTOR_MAX);
  const pin = ($<HTMLInputElement>('rPin')?.value || '').trim();

  if (!name || !ci || !SCHEMA_LIMITS.PIN_PATTERN.test(pin)) {
    showToast('Completa Nombre, C.I. y un PIN de 4 dígitos', 'err');
    return;
  }
  if (state.employees.some((e) => normalizeCi(e.ci) === normalizeCi(ci))) {
    showToast('Ya existe un registro con esa C.I. Usa "Ingresar" o recupera tu PIN.', 'err');
    setAuthTab('login');
    return;
  }

  const empId = generateEmployeeId(ci);
  const hasIps = mobRegHasIps;
  const ipsAmount = hasIps ? DEFAULT_IPS_GS : 0;
  try {
    await setDoc(doc(db, 'employees', empId), {
      name,
      ci,
      ciNormalized: normalizeCi(ci),
      sector,
      pin,
      hireDate: todayStr(),
      hourlyRate: 15000,
      overtimePct: 50,
      hasIps,
      ipsAmount,
      lastClosedDate: '',
      carryOverBalance: 0,
      pinResetEnabled: false,
      ownerUid: currentUser.uid,
      email: currentUser.email || '',
      active: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    saveRememberedMobUser({
      employeeId: empId,
      name,
      ci,
      sector,
    });
    localStorage.setItem(MOB_KEY, empId);
    sessionStorage.setItem(MOB_KEY, empId);
    ($<HTMLFormElement>('fReg'))?.reset();
    setMobRegIps(false);
    const rSec = $<HTMLInputElement>('rSec');
    if (rSec) rSec.value = 'Ganado';
    renderMobShell();
    startGpsLoop();
    showToast(`Cuenta creada para ${name} (${hasIps ? 'CON IPS' : 'SIN IPS'})`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `employees/${empId}`);
    showToast('No se pudo crear la cuenta en Firestore', 'err');
  }
}

async function mobResetPin(): Promise<void> {
  if (!currentUser || !currentUser.emailVerified) {
    showToast('Conecta tu cuenta Google primero para recuperar tu ficha en la nube', 'err');
    return;
  }

  const prefillCi = ($<HTMLInputElement>('lId')?.value || '').trim();
  const res = await openModal({
    title: 'Recuperar Ficha e Historial por C.I.',
    body: 'Ingresa tu número de C.I. y crea un PIN nuevo de 4 dígitos. Si cambiaste de celular, solicita antes al Admin presionar "Resetear PIN" en tu ficha.',
    inputLabel: 'Número de C.I.',
    inputPlaceholder: 'Ej. 4.123.456',
    defaultValue: prefillCi,
    inputMaxLength: SCHEMA_LIMITS.CI_MAX,
    input2Label: 'Nuevo PIN (4 dígitos)',
    input2Type: 'password',
    input2Placeholder: '1234',
    input2MaxLength: 4,
    confirmText: 'Recuperar Cuenta y Entrar',
    confirmClass: 'btn-pri',
  });

  if (!Array.isArray(res)) return;
  const [ciInput, newPin] = res;
  const targetNorm = normalizeCi(ciInput);

  if (!targetNorm) {
    showToast('Ingresa tu número de C.I.', 'err');
    return;
  }
  if (!SCHEMA_LIMITS.PIN_PATTERN.test(newPin)) {
    showToast('El nuevo PIN debe tener exactamente 4 dígitos numéricos', 'err');
    return;
  }

  // 1. Search local accessible state first
  let targetEmp: EmployeeDoc | null =
    state.employees.find((e) => normalizeCi(e.ci) === targetNorm) || null;

  // 2. If not in local state (e.g. lost phone / new Google account), query unlocked recovery records in Firestore
  if (!targetEmp) {
    try {
      const snap = await getDocs(
        query(collection(db, 'employees'), where('pinResetEnabled', '==', true))
      );
      const match = snap.docs.find((d) => {
        const data = d.data() as Omit<EmployeeDoc, 'id'>;
        return normalizeCi(data.ci || '') === targetNorm || data.ciNormalized === targetNorm;
      });
      if (match) {
        targetEmp = { id: match.id, ...(match.data() as Omit<EmployeeDoc, 'id'>) };
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, 'employees(pinResetEnabled)');
    }
  }

  if (!targetEmp) {
    showToast('No se encontró una ficha con esa C.I. habilitada para recuperación. Pide al Admin presionar "Resetear PIN".', 'err');
    return;
  }

  try {
    const isRecoveryClaim = !isCloudAdmin && targetEmp.ownerUid !== currentUser.uid;
    const patch: Record<string, unknown> = isRecoveryClaim
      ? {
          ownerUid: currentUser.uid,
          email: currentUser.email || '',
          pin: newPin,
          pinResetEnabled: false,
          updatedAt: serverTimestamp(),
        }
      : {
          pin: newPin,
          pinResetEnabled: false,
          updatedAt: serverTimestamp(),
        };

    await updateDoc(doc(db, 'employees', targetEmp.id), patch);
    saveRememberedMobUser({
      employeeId: targetEmp.id,
      name: targetEmp.name,
      ci: targetEmp.ci,
      sector: targetEmp.sector,
    });
    localStorage.setItem(MOB_KEY, targetEmp.id);
    sessionStorage.setItem(MOB_KEY, targetEmp.id);
    if (!state.employees.some((e) => e.id === targetEmp!.id)) {
      state.employees.push({ ...targetEmp, pin: newPin, ownerUid: currentUser.uid, pinResetEnabled: false });
    }
    renderMobShell();
    startGpsLoop();
    showToast(`✓ Ficha de ${targetEmp.name} recuperada con nuevo PIN`, 'ok');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `employees/${targetEmp.id}`);
    showToast('No se pudo actualizar el PIN. Pide al Admin habilitar "Resetear PIN".', 'err');
  }
}

function mobLogout(): void {
  localStorage.removeItem(MOB_KEY);
  sessionStorage.removeItem(MOB_KEY);
  mobExtraUnlockedForKey = '';
  stopGpsLoop();
  renderMobShell();
  showToast('Sesión cerrada — ingresa tu PIN para volver a entrar', 'info');
}

function setMobSub(sub: MobSubTab): void {
  $('subPunchBtn')?.classList.toggle('active', sub === 'punch');
  $('subHoursBtn')?.classList.toggle('active', sub === 'hours');
  $('subPunch')?.classList.toggle('hidden', sub !== 'punch');
  $('subHours')?.classList.toggle('hidden', sub !== 'hours');
  if (sub === 'hours') renderMobHours();
}

function shiftMobDate(delta: number): void {
  const mDate = $<HTMLInputElement>('mDate');
  if (!mDate) return;
  mDate.value = shiftDateStr(mDate.value || todayStr(), delta);
  mobExtraUnlockedForKey = '';
  renderMob();
}

function renderMobShell(): void {
  const mobAuth = $('mobAuth');
  const mobApp = $('mobApp');
  const emp = getActiveMobEmployee();

  renderRememberedMobAuthUI();

  if (mobAuth && mobApp) {
    const showApp = Boolean(emp && currentUser && currentUser.emailVerified);
    mobAuth.classList.toggle('hidden', showApp);
    mobApp.classList.toggle('hidden', !showApp);
  }

  if (emp) {
    const meta = $('mMeta');
    if (meta) meta.textContent = `${emp.name} • C.I. ${emp.ci} • ${emp.sector}`;
    const mDate = $<HTMLInputElement>('mDate');
    if (mDate && !mDate.value) mDate.value = todayStr();
    const hMonth = $<HTMLInputElement>('hMonth');
    if (hMonth && !hMonth.value) hMonth.value = currentMonthStr();
    renderMob();
    renderMobHours();
  }
}

function getEffectiveMobMarkContext(emp: EmployeeDoc): {
  dateStr: string;
  mark: AttendanceMarkDoc | undefined;
  isOvernightAnchored: boolean;
} {
  const today = todayStr();
  const selectedDate = $<HTMLInputElement>('mDate')?.value || today;
  if (selectedDate === today) {
    const overnight = findOpenOvernightMark(emp.id, today);
    if (overnight) {
      return {
        dateStr: overnight.dateStr,
        mark: overnight.mark,
        isOvernightAnchored: true,
      };
    }
  }
  return {
    dateStr: selectedDate,
    mark: state.marks[makeMarkDocId(emp.id, selectedDate)],
    isOvernightAnchored: false,
  };
}

interface NextMobPunchState {
  locked: boolean;
  slot: MarkSlot | null;
  label: string;
  canUnlockExtra: boolean;
  nextExtraLabel: string;
  extraPairsCount: number;
}

function getNextMobPunchState(
  emp: EmployeeDoc,
  effectiveDate: string,
  mk?: AttendanceMarkDoc
): NextMobPunchState {
  if (!mk || !mk.e1) {
    return { locked: false, slot: 'e1', label: '1. Entrada Mañana', canUnlockExtra: false, nextExtraLabel: '', extraPairsCount: 0 };
  }
  if (!mk.s2) {
    return { locked: false, slot: 's2', label: '2. Salida Almuerzo', canUnlockExtra: false, nextExtraLabel: '', extraPairsCount: 0 };
  }
  if (!mk.e3) {
    return { locked: false, slot: 'e3', label: '3. Entrada Tarde', canUnlockExtra: false, nextExtraLabel: '', extraPairsCount: 0 };
  }
  if (!mk.s4) {
    return { locked: false, slot: 's4', label: '4. Salida Final', canUnlockExtra: false, nextExtraLabel: '', extraPairsCount: 0 };
  }

  const extras = Array.isArray(mk.extraPunches) ? mk.extraPunches : [];
  if (extras.length > 0) {
    const lastIdx = extras.length - 1;
    const last = extras[lastIdx];
    if (last && last.in && !last.out) {
      return {
        locked: false,
        slot: `ex_${lastIdx}_out`,
        label: `${4 + lastIdx * 2 + 2}. Salida Extra ${lastIdx + 1}`,
        canUnlockExtra: false,
        nextExtraLabel: '',
        extraPairsCount: extras.length,
      };
    }
  }

  const nextIdx = extras.length;
  const nextLabel = `${4 + nextIdx * 2 + 1}. Entrada Extra ${nextIdx + 1}`;
  const unlockKey = `${emp.id}_${effectiveDate}`;
  if (mobExtraUnlockedForKey === unlockKey && nextIdx < 100) {
    return {
      locked: false,
      slot: `ex_${nextIdx}_in`,
      label: nextLabel,
      canUnlockExtra: false,
      nextExtraLabel: '',
      extraPairsCount: extras.length,
    };
  }

  return {
    locked: true,
    slot: null,
    label: '',
    canUnlockExtra: nextIdx < 100,
    nextExtraLabel: nextLabel,
    extraPairsCount: extras.length,
  };
}

function unlockMobExtraShift(): void {
  const emp = getActiveMobEmployee();
  if (!emp) return;
  const ctx = getEffectiveMobMarkContext(emp);
  mobExtraUnlockedForKey = `${emp.id}_${ctx.dateStr}`;
  renderMob();
  showToast('✓ Huella liberada — toca la huella dactilar para registrar la marcación', 'ok');
}

function renderMob(): void {
  const emp = getActiveMobEmployee();
  if (!emp) return;

  const ctx = getEffectiveMobMarkContext(emp);
  const { dateStr, mark: mk, isOvernightAnchored } = ctx;
  const isLiveDay = dateStr === todayStr() || isOvernightAnchored;
  const { normSec, extSec } = computeDayHours(mk, dateStr, state.rules, isLiveDay);

  const mNorm = $('mNorm');
  const mExt = $('mExt');
  const mMarks = $('mMarks');
  const fpLbl = $('fpLbl');
  const fpBtn = $('fpBtn');
  const extraBtn = $('btnMobAddExtra');
  const nightBanner = $('mobNightBanner');
  const userMarqueeText = $('mobUserMarqueeText');

  if (mNorm) mNorm.textContent = fmtHMS(normSec);
  if (mExt) mExt.textContent = fmtHMS(extSec);

  const ringCirc = 144.51;
  const dayCapSec = (typeof state.rules.wd === 'number' && state.rules.wd >= 1 ? state.rules.wd : 8) * 3600;
  const normRatio = normSec > 0 ? Math.min(1, Math.max(0.06, normSec / dayCapSec)) : 0;
  const extRatio = extSec > 0 ? Math.min(1, Math.max(0.08, extSec / dayCapSec)) : 0;
  const normRing = $('mNormRing');
  const extRing = $('mExtRing');
  if (normRing) normRing.setAttribute('stroke-dashoffset', (ringCirc * (1 - normRatio)).toFixed(2));
  if (extRing) extRing.setAttribute('stroke-dashoffset', (ringCirc * (1 - extRatio)).toFixed(2));

  if (userMarqueeText && userMarqueeText.textContent !== emp.name) {
    userMarqueeText.textContent = emp.name;
  }

  if (nightBanner) {
    if (isOvernightAnchored) {
      nightBanner.classList.remove('hidden');
      nightBanner.textContent = `⚠️ Turno nocturno abierto desde ${dateStr} — marca tu salida para cerrarlo; luego se iniciará el día de hoy.`;
    } else {
      nightBanner.classList.add('hidden');
      nightBanner.textContent = '';
    }
  }

  if (mMarks) {
    const ts = mk?.punchTs || {};
    const slotRow = (title: string, val?: string, punchMs?: number, isExtra = false) => {
      const shown = formatTimeWithNextDayTag(val, punchMs, dateStr);
      return `<div class="mob-mark-row${isExtra ? ' extra' : ''}">
        <span class="lbl">${escapeHtml(title)}</span>
        <span class="val${val ? '' : ' empty'}">${escapeHtml(shown)}</span>
      </div>`;
    };

    let html =
      slotRow('1. Entrada Mañana', mk?.e1, ts.e1) +
      slotRow('2. Salida Almuerzo', mk?.s2, ts.s2) +
      slotRow('3. Entrada Tarde', mk?.e3, ts.e3) +
      slotRow('4. Salida Final', mk?.s4, ts.s4);

    const extras = Array.isArray(mk?.extraPunches) ? mk.extraPunches : [];
    extras.forEach((pair, idx) => {
      html += slotRow(`${4 + idx * 2 + 1}. Entrada Extra ${idx + 1}`, pair.in, pair.inTs, true);
      html += slotRow(`${4 + idx * 2 + 2}. Salida Extra ${idx + 1}`, pair.out, pair.outTs, true);
    });

    mMarks.innerHTML = html;
  }

  const nextState = getNextMobPunchState(emp, dateStr, mk);

  if (fpBtn) {
    fpBtn.classList.toggle('locked', nextState.locked);
  }
  if (extraBtn) {
    const showExtraBtn = nextState.locked && nextState.canUnlockExtra;
    extraBtn.classList.toggle('hidden', !showExtraBtn);
    if (showExtraBtn) {
      extraBtn.textContent = `+ Agregar Otra Marcación (Liberar huella)`;
    }
  }
  if (fpLbl) {
    if (!nextState.locked && nextState.slot) {
      fpLbl.textContent = `Toca la huella para marcar: ${nextState.label}`;
    } else if (nextState.canUnlockExtra) {
      fpLbl.textContent = 'Toca "+ Agregar Otra Marcación" para liberar la huella';
    } else {
      fpLbl.textContent = 'Límite diario de marcaciones alcanzado';
    }
  }
}

let mobWeekOffset = 0;

function setMobWeekPreset(offset: number): void {
  mobWeekOffset = offset;
  const rangeEl = $<HTMLSelectElement>('hRange');
  if (rangeEl) rangeEl.value = 'WEEK';
  renderMobHours();
}

function onMobRangeSelectChange(): void {
  const range = $<HTMLSelectElement>('hRange')?.value || 'WEEK';
  if (range === 'WEEK') mobWeekOffset = 0;
  renderMobHours();
}

function shiftMobHoursNav(delta: number): void {
  const rangeEl = $<HTMLSelectElement>('hRange');
  const range = rangeEl?.value || 'WEEK';
  if (range === 'WEEK') {
    mobWeekOffset += delta;
    renderMobHours();
    return;
  }
  const monthEl = $<HTMLInputElement>('hMonth');
  const cur = monthEl?.value || currentMonthStr();
  const [yStr, mStr] = cur.split('-');
  const dt = new Date(Number(yStr) || new Date().getFullYear(), (Number(mStr) || 1) - 1 + delta, 1);
  if (monthEl) {
    monthEl.value = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
  }
  renderMobHours();
}

function buildSegmentedProgressHtml(ratio: number, tone: 'teal' | 'green'): string {
  const totalBlocks = 6;
  const clamped = Math.max(0, Math.min(1, ratio));
  const filledExact = clamped * totalBlocks;
  let html = '';
  for (let i = 0; i < totalBlocks; i++) {
    let cls = `${tone}-off`;
    if (filledExact >= i + 0.75) {
      cls = `${tone}-on`;
    } else if (filledExact > i + 0.05) {
      cls = `${tone}-mid`;
    }
    html += `<div class="mh-seg ${cls}"></div>`;
  }
  return html;
}

function renderMobHours(): void {
  const emp = getActiveMobEmployee();
  if (!emp) return;
  const range = $<HTMLSelectElement>('hRange')?.value || 'WEEK';
  const monthEl = $<HTMLInputElement>('hMonth');
  if (monthEl && !monthEl.value) monthEl.value = currentMonthStr();
  const month = monthEl?.value || currentMonthStr();

  const baseWeek = getCurrentWeekDates();
  const activeWeekDates = baseWeek.map((d) => shiftDateStr(d, mobWeekOffset * 7));
  const dates = range === 'WEEK' ? activeWeekDates : getMonthDates(month, range);
  const today = todayStr();
  const yesterday = shiftDateStr(today, -1);

  let sumNorm = 0;
  let sumExt = 0;
  const items: string[] = [];
  const dayStats = new Map<string, { workedSec: number; normSec: number; extSec: number }>();

  for (const d of dates) {
    const isClosedDay = Boolean(emp.lastClosedDate && d <= emp.lastClosedDate);
    if (isClosedDay) {
      dayStats.set(d, { workedSec: 0, normSec: 0, extSec: 0 });
      continue;
    }
    const mk = state.marks[makeMarkDocId(emp.id, d)];
    const hasAny = Boolean(
      mk && (mk.e1 || mk.s2 || mk.e3 || mk.s4 || (mk.extraPunches && mk.extraPunches.length))
    );
    const { workedSec, normSec, extraPunchesSec, extSec, crossedMidnight } = computeDayHours(
      mk,
      d,
      state.rules,
      d === today || d === yesterday
    );
    dayStats.set(d, { workedSec, normSec, extSec });
    sumNorm += normSec;
    sumExt += extSec;
    if (hasAny && mk) {
      const closedTag = '';
      const nightTag = crossedMidnight ? ' • 🌙 Nocturno' : '';
      const ts = mk.punchTs || {};
      const extras = Array.isArray(mk.extraPunches) ? mk.extraPunches : [];
      const dayNormalCapH = typeof state.rules.wd === 'number' && state.rules.wd >= 8 ? state.rules.wd : 8;
      const normCapLabel = `Normales (hasta ${dayNormalCapH}h)`;
      const extCapLabel = `Extras (> ${dayNormalCapH}h)`;

      const compactRow = (lbl: string, val?: string, ms?: number, isExtra = false) =>
        `<div class="mob-mark-row${isExtra ? ' extra' : ''}">
          <span class="lbl">${escapeHtml(lbl)}</span>
          <span class="val${val ? '' : ' empty'}">${escapeHtml(formatTimeWithNextDayTag(val, ms, d))}</span>
        </div>`;

      let amberHtml = '';
      if (extras.length > 0) {
        const extraRows = extras
          .map(
            (p, i) =>
              compactRow(`${4 + i * 2 + 1}. Entrada Extra ${i + 1}`, p.in, p.inTs, true) +
              compactRow(`${4 + i * 2 + 2}. Salida Extra ${i + 1}`, p.out, p.outTs, true)
          )
          .join('');
        amberHtml = `<div class="mh-amber-box">
          <div style="font-weight:800;color:#92400e;font-size:11px;margin-bottom:2px">⏱️ Marcas Adicionales (5ª en adelante)</div>
          <div style="font-size:9.5px;color:#b45309;margin-bottom:3px">Se suman al total del día: hasta ${dayNormalCapH}h son Normales y pasando ${dayNormalCapH}h van a Extras.</div>
          ${extraRows}
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px;padding-top:4px;border-top:1px dashed #fcd34d;font-size:11px;color:#92400e;font-weight:700">
            <span>Subtotal Marcas Adicionales</span>
            <span>${fmtHMS(extraPunchesSec)}</span>
          </div>
        </div>`;
      }

      const totalPairsCount = (mk.e1 || mk.s2 ? 1 : 0) + (mk.e3 || mk.s4 ? 1 : 0) + extras.length;

      items.push(`<div class="mh-card">
        <div style="display:flex;justify-content:space-between;align-items:center;font-weight:800;margin-bottom:5px;font-size:11.5px;gap:6px">
          <span>${escapeHtml(d)}${nightTag}${closedTag}</span>
          <span style="color:#2563eb;font-size:11px">${totalPairsCount} par${totalPairsCount === 1 ? '' : 'es'} registrado${totalPairsCount === 1 ? '' : 's'}</span>
        </div>
        <div>
          ${compactRow('1. Entrada Mañana', mk.e1, ts.e1)}
          ${compactRow('2. Salida Almuerzo', mk.s2, ts.s2)}
          ${compactRow('3. Entrada Tarde', mk.e3, ts.e3)}
          ${compactRow('4. Salida Final', mk.s4, ts.s4)}
        </div>
        ${amberHtml}
        <div class="mh-total-bar" style="flex-direction:column;align-items:stretch;gap:4px">
          <div style="display:flex;justify-content:space-between;align-items:center;font-size:10.5px;color:#cbd5e1;font-weight:600">
            <span>${normCapLabel}</span>
            <span style="color:#f8fafc">${fmtHMS(normSec)}</span>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;font-size:10.5px;color:#fde68a;font-weight:600">
            <span>${extCapLabel}</span>
            <span style="color:#fbbf24">${fmtHMS(extSec)}</span>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;border-top:1px solid rgba(255,255,255,.15);padding-top:4px;margin-top:2px">
            <span style="font-size:11.5px;font-weight:800">Total Acumulado del Día</span>
            <span style="color:#4ade80;font-size:12.5px;font-weight:800">${fmtHMS(workedSec)}</span>
          </div>
        </div>
      </div>`);
    }
  }

  const setTxt = (id: string, val: string) => {
    const el = $(id);
    if (el) el.textContent = val;
  };
  setTxt('hNorm', fmtHMS(sumNorm));
  setTxt('hExt', fmtHMS(sumExt));
  setTxt('hTot', fmtHMS(sumNorm + sumExt));

  // Visual presentation: card title, week calendar strip, vertical blue bars, and segmented blocks
  const titleEl = $('mhVisualTitle');
  if (titleEl) {
    if (range === 'WEEK') {
      titleEl.textContent = mobWeekOffset === -1 ? 'Horario Semanal (Pasada)' : 'Horario Semanal';
    } else if (range === '1') {
      titleEl.textContent = `1ra Quincena (${month})`;
    } else if (range === '2') {
      titleEl.textContent = `2da Quincena (${month})`;
    } else {
      titleEl.textContent = `Resumen Mensual (${month})`;
    }
  }

  $('mhBtnWeekNow')?.classList.toggle('active', range === 'WEEK' && mobWeekOffset === 0);
  $('mhBtnWeekPrev')?.classList.toggle('active', range === 'WEEK' && mobWeekOffset === -1);

  const monthNamesShort = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const dowLabels = ['Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sa', 'Do'];
  const stripDates = range === 'WEEK' ? activeWeekDates : baseWeek;
  const weekStripEl = $('mhWeekStrip');
  if (weekStripEl) {
    weekStripEl.innerHTML = stripDates
      .map((d, idx) => {
        const [yStr, mStr, dayStr] = d.split('-');
        const mName = monthNamesShort[(Number(mStr) || 1) - 1] || '';
        const stat = dayStats.get(d);
        const isToday = d === today;
        const dotCls =
          stat && stat.extSec > 0 ? 'extra' : stat && stat.workedSec > 0 ? 'work' : '';
        const topLbl = idx === 0 ? mName : dowLabels[idx] || '';
        const yrHtml = idx === 0 ? `<div class="mh-day-yr">${escapeHtml(yStr)}</div>` : '';
        return `<div class="mh-day-col${isToday ? ' is-today' : ''}">
          <div class="mh-day-dow">${escapeHtml(topLbl)}</div>
          <div class="mh-day-num">${escapeHtml(String(Number(dayStr) || dayStr))}</div>
          ${yrHtml}
          <span class="mh-day-dot ${dotCls}"></span>
        </div>`;
      })
      .join('');
  }

  // 7-bar blue chart (daily in WEEK mode, 7 buckets in quincena/month mode)
  const barSecValues: number[] = [];
  if (range === 'WEEK') {
    for (const d of activeWeekDates) {
      barSecValues.push(dayStats.get(d)?.workedSec || 0);
    }
  } else {
    const buckets = [0, 0, 0, 0, 0, 0, 0];
    dates.forEach((d, idx) => {
      const bIdx = Math.min(6, Math.floor((idx * 7) / Math.max(1, dates.length)));
      buckets[bIdx] += dayStats.get(d)?.workedSec || 0;
    });
    barSecValues.push(...buckets);
  }
  const maxBarSec = Math.max(1, ...barSecValues);
  const barChartEl = $('mhBarChart');
  if (barChartEl) {
    barChartEl.innerHTML = barSecValues
      .map((sec) => {
        if (sec <= 0) return `<div class="mh-bar empty" style="height:10px"></div>`;
        const hPx = Math.max(14, Math.min(50, Math.round((sec / maxBarSec) * 50)));
        return `<div class="mh-bar" style="height:${hPx}px" title="${escapeHtml(fmtHMS(sec))}"></div>`;
      })
      .join('');
  }

  const dayCap = typeof state.rules.wd === 'number' && state.rules.wd >= 1 ? state.rules.wd : 8;
  const targetNormSec =
    range === 'WEEK' ? dayCap * 6 * 3600 : range === 'ALL' ? dayCap * 24 * 3600 : dayCap * 12 * 3600;
  const targetExtSec = range === 'WEEK' ? 24 * 3600 : 48 * 3600;

  const normSegsEl = $('mhNormSegs');
  const extSegsEl = $('mhExtSegs');
  if (normSegsEl) normSegsEl.innerHTML = buildSegmentedProgressHtml(sumNorm / Math.max(1, targetNormSec), 'teal');
  if (extSegsEl) extSegsEl.innerHTML = buildSegmentedProgressHtml(sumExt / Math.max(1, targetExtSec), 'green');

  const hList = $('hList');
  if (hList) {
    hList.innerHTML = items.length
      ? items.reverse().join('')
      : `<div style="text-align:center;color:#64748b;padding:16px;font-size:12px">Sin marcaciones en este período.</div>`;
  }
}

// === Biometric Fingerprint Punch ===
function fpDown(): void {
  const btn = $('fpBtn');
  if (btn?.classList.contains('locked')) {
    showToast('Toca "+ Agregar Otra Marcación" primero para liberar la huella', 'info');
    return;
  }
  if (btn) btn.classList.add('scan');
  fpHolding = true;
  if (fpHoldTimer) window.clearTimeout(fpHoldTimer);
  fpHoldTimer = window.setTimeout(() => {
    if (fpHolding) {
      fpHolding = false;
      if (btn) btn.classList.remove('scan');
      void recordPunch();
    }
  }, 420);
}

function fpUp(): void {
  const btn = $('fpBtn');
  if (btn) btn.classList.remove('scan');
  if (btn?.classList.contains('locked')) {
    fpHolding = false;
    return;
  }
  if (fpHolding) {
    fpHolding = false;
    if (fpHoldTimer) window.clearTimeout(fpHoldTimer);
    void recordPunch();
  }
}

function fpCancel(): void {
  fpHolding = false;
  if (fpHoldTimer) window.clearTimeout(fpHoldTimer);
  $('fpBtn')?.classList.remove('scan');
}

async function recordPunch(): Promise<void> {
  if (!currentUser || !currentUser.emailVerified) {
    showToast('Conecta Google para registrar marcaciones en vivo', 'err');
    return;
  }
  const emp = getActiveMobEmployee();
  if (!emp) return;

  const ctx = getEffectiveMobMarkContext(emp);
  const { dateStr, mark: existingMark, isOvernightAnchored } = ctx;
  if (!SCHEMA_LIMITS.DATE_PATTERN.test(dateStr)) {
    showToast('Fecha inválida', 'err');
    return;
  }

  const nextState = getNextMobPunchState(emp, dateStr, existingMark);
  if (nextState.locked || !nextState.slot) {
    showToast('Toca "+ Agregar Otra Marcación" para liberar la huella', 'info');
    return;
  }

  const markId = makeMarkDocId(emp.id, dateStr);
  const nowMs = Date.now();
  const stamp = nowTimeStr();
  const markRef = doc(db, 'marks', markId);

  const nextBase: Record<BaseMarkSlot, string> = {
    e1: existingMark?.e1 || '',
    s2: existingMark?.s2 || '',
    e3: existingMark?.e3 || '',
    s4: existingMark?.s4 || '',
  };
  const nextTs = cleanPunchTs(existingMark?.punchTs);
  const nextExtras = cleanExtraPunches(existingMark?.extraPunches);

  const exInfo = parseExtraSlot(nextState.slot);
  if (exInfo) {
    while (nextExtras.length <= exInfo.idx) {
      nextExtras.push({ in: '', out: '' });
    }
    const pair = { ...nextExtras[exInfo.idx] };
    if (exInfo.field === 'in') {
      pair.in = stamp;
      pair.inTs = nowMs;
    } else {
      pair.out = stamp;
      pair.outTs = nowMs;
    }
    nextExtras[exInfo.idx] = pair;
  } else {
    const bSlot = nextState.slot as BaseMarkSlot;
    nextBase[bSlot] = stamp;
    nextTs[bSlot] = nowMs;
  }

  try {
    if (!existingMark) {
      const createdDoc: AttendanceMarkDoc = {
        id: markId,
        employeeId: emp.id,
        ownerUid: emp.ownerUid || currentUser.uid,
        date: dateStr,
        e1: nextBase.e1,
        s2: nextBase.s2,
        e3: nextBase.e3,
        s4: nextBase.s4,
        punchTs: nextTs,
        extraPunches: nextExtras,
        lat: lastCoords ? lastCoords.lat : 0,
        lng: lastCoords ? lastCoords.lng : 0,
        hasGps: Boolean(lastCoords),
      };
      await setDoc(markRef, {
        employeeId: createdDoc.employeeId,
        ownerUid: createdDoc.ownerUid,
        date: createdDoc.date,
        e1: createdDoc.e1,
        s2: createdDoc.s2,
        e3: createdDoc.e3,
        s4: createdDoc.s4,
        punchTs: nextTs,
        extraPunches: nextExtras,
        lat: createdDoc.lat,
        lng: createdDoc.lng,
        hasGps: createdDoc.hasGps,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      state.marks[markId] = createdDoc;
    } else {
      await updateDoc(markRef, {
        e1: nextBase.e1,
        s2: nextBase.s2,
        e3: nextBase.e3,
        s4: nextBase.s4,
        punchTs: nextTs,
        extraPunches: nextExtras,
        lat: lastCoords ? lastCoords.lat : existingMark.lat || 0,
        lng: lastCoords ? lastCoords.lng : existingMark.lng || 0,
        hasGps: Boolean(lastCoords || existingMark.hasGps),
        updatedAt: serverTimestamp(),
      });
      state.marks[markId] = {
        ...existingMark,
        e1: nextBase.e1,
        s2: nextBase.s2,
        e3: nextBase.e3,
        s4: nextBase.s4,
        punchTs: nextTs,
        extraPunches: nextExtras,
      };
    }

    if (exInfo && exInfo.field === 'in') {
      // Consumed unlock; exit remains unlocked automatically until closed, then requires releasing fingerprint again
      mobExtraUnlockedForKey = '';
    }

    unmarkClearedMarkId(markId);
    saveLocalCache();
    syncGlobalMarksDependents();

    if (navigator.vibrate) {
      try {
        navigator.vibrate(80);
      } catch {
        // ignore
      }
    }

    const closedOvernight = isOvernightAnchored && !hasOpenPunch(state.marks[markId]);
    if (closedOvernight) {
      showToast(`✓ ${nextState.label} cerrada (${stamp}). Turno nocturno del ${dateStr} finalizado.`, 'ok');
    } else {
      showToast(`✓ ${nextState.label} marcada a las ${stamp}`, 'ok');
    }
    void captureAndPushGps(true);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `marks/${markId}`);
    showToast('No se pudo guardar la marcación en Firestore', 'err');
  }
}

// === Live GPS Tracking ===
function updateGpsStatusText(text: string): void {
  const el = $('fpMsg');
  if (el) el.textContent = text;
}

function getBrowserPosition(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('GPS no soportado en este navegador'));
      return;
    }
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 9000,
      maximumAge: 5000,
    });
  });
}

async function captureAndPushGps(forceHistory = false): Promise<void> {
  if (!currentUser || !currentUser.emailVerified) return;
  const emp = getActiveMobEmployee();
  if (!emp) return;

  try {
    const pos = await getBrowserPosition();
    const lat = Number(pos.coords.latitude.toFixed(6));
    const lng = Number(pos.coords.longitude.toFixed(6));
    const accuracy = Math.min(100000, Math.max(0, Math.round(pos.coords.accuracy || 0)));
    lastCoords = { lat, lng, accuracy };

    const dateStr = todayStr();
    const timeStr = nowTimeStr();
    updateGpsStatusText(`GPS EN VIVO • ±${accuracy}m • ${timeStr}`);

    await setDoc(doc(db, 'gpsLive', emp.id), {
      employeeId: emp.id,
      ownerUid: emp.ownerUid || currentUser.uid,
      empName: emp.name.slice(0, SCHEMA_LIMITS.NAME_MAX),
      sector: emp.sector.slice(0, SCHEMA_LIMITS.SECTOR_MAX),
      lat,
      lng,
      accuracy,
      date: dateStr,
      time: timeStr,
      updatedAt: serverTimestamp(),
    });

    const histId = makeMarkDocId(emp.id, dateStr);
    const histRef = doc(db, 'gpsHistory', histId);
    const histSnap = await getDoc(histRef);
    const existingPts =
      histSnap.exists() && Array.isArray(histSnap.data().points)
        ? (histSnap.data().points as { lat: number; lng: number; t: string }[])
        : [];

    const lastPt = existingPts[existingPts.length - 1];
    const movedEnough =
      !lastPt ||
      Math.abs(lastPt.lat - lat) > 0.00012 ||
      Math.abs(lastPt.lng - lng) > 0.00012;

    if (forceHistory || movedEnough) {
      const nextPts = [...existingPts, { lat, lng, t: timeStr }].slice(-SCHEMA_LIMITS.GPS_POINTS_MAX);
      await setDoc(histRef, {
        employeeId: emp.id,
        ownerUid: emp.ownerUid || currentUser.uid,
        date: dateStr,
        points: nextPts,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Permiso de ubicación pendiente';
    updateGpsStatusText(`GPS inactivo (${msg})`);
  }
}

function startGpsLoop(): void {
  stopGpsLoop();
  void captureAndPushGps(true);
  gpsTimer = window.setInterval(() => {
    void captureAndPushGps(false);
  }, 10000);
}

function stopGpsLoop(): void {
  if (gpsTimer !== null) {
    window.clearInterval(gpsTimer);
    gpsTimer = null;
  }
}

async function enableGpsOnce(): Promise<void> {
  try {
    const pos = await getBrowserPosition();
    const lat = pos.coords.latitude.toFixed(5);
    const lng = pos.coords.longitude.toFixed(5);
    const acc = Math.round(pos.coords.accuracy || 0);
    lastCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: acc };
    showToast(`GPS activo: ${lat}, ${lng} (±${acc}m)`, 'ok');
    if (getActiveMobEmployee()) await captureAndPushGps(true);
  } catch (err) {
    showToast(`No se pudo obtener GPS: ${err instanceof Error ? err.message : 'permiso denegado'}`, 'err');
  }
}

// === Global Render & Clock ===
function renderAll(): void {
  applyBrandingAndRules();
  renderSectorDropdowns();
  renderHoy();
  renderEmployees();
  renderPayrollHistory();
  recalcSalaryLive();
  recalcLegalLive();
  renderExtractos();
  renderExpenses();
  renderCal();
  renderRanking();
  renderAuthorizedAdmins();
  renderMobShell();
}

function startClock(): void {
  if (clockTimer !== null) window.clearInterval(clockTimer);
  const tick = () => {
    const t = nowTimeStr();
    const mClock = $('mClock');
    if (mClock) mClock.textContent = `${todayStr()} • ${t}`;
    if (getActiveMobEmployee()) renderMob();
    if (localStorage.getItem(ADM_KEY) === '1') renderHoy();
  };
  tick();
  clockTimer = window.setInterval(tick, 1000);
}

// === Expose handlers for inline HTML attributes ===
Object.assign(window, {
  setLayout,
  loginAdmin,
  logoutAdmin,
  openAdminCover,
  openTab,
  openRrhhSub,
  toggleRegEmpBox,
  onNewEmpIpsToggle,
  onEdEmpIpsToggle,
  saveNewEmployee,
  closeEmpEdit,
  applyEmpEdit,
  resetEmpPin,
  deleteEmp,
  onPayEmpChange,
  onPayApplyIpsToggle,
  onPayIpsManualInput,
  onPayPaidManualInput,
  resetPaidAmountToAuto,
  clearSalaryForm,
  pullHoursSinceLastClose,
  recalcSalaryLive,
  liquidateAndClosePeriod,
  openSalarySheetPreview,
  openHistoricalPayrollSheet,
  onPayHistSearchInput,
  onPayHistEmpSelect,
  clearPayrollHistoryFilters,
  openPayrollHistoryExtractSheet,
  renderPayrollHistory,
  closePaySheetModal,
  printActivePaySheet,
  downloadActivePaySheetPdf,
  printSalaryReceipt,
  downloadSalaryPdf,
  onLegEmpChange,
  onLegHourlyRateInput,
  onLegSalaryInput,
  onLegReasonChange,
  addLegalConceptRow,
  removeLegalConceptRow,
  clearLegalForm,
  recalcLegalLive,
  saveLegalLiquidation,
  printLegalReceipt,
  downloadLegalPdf,
  setExtPreset,
  renderExtractos,
  printExtractoReceipt,
  downloadExtractoPdf,
  addCustomSector,
  saveImmutableExpense,
  renderExpenses,
  printExpensesReceipt,
  downloadExpensesPdf,
  toggleCalDetail,
  renderCal,
  openAddHourModal,
  closeAddHourModal,
  saveAddHourModal,
  setGpsMode,
  refreshGps,
  setMapLayer,
  centerGps,
  toggleStreetViewMode,
  openStreetView,
  openStreetViewAtMapCenter,
  closeStreetViewModal,
  setRankingMode,
  setRankingDateFilter,
  toggleAllRankingSelection,
  renderRanking,
  printRankingReceipt,
  downloadRankingPdf,
  uploadLogo,
  clearLogo,
  openMobileLogoPicker,
  saveRules,
  addAuthorizedAdmin,
  removeAuthorizedAdmin,
  enableGpsOnce,
  wipeAllData,
  unlockAdminPin,
  setAuthTab,
  setMobRegIps,
  mobLogin,
  mobResetPin,
  mobRegister,
  mobLogout,
  clearRememberedMobUser,
  setMobSub,
  shiftMobDate,
  unlockMobExtraShift,
  renderMob,
  fpDown,
  fpUp,
  fpCancel,
  renderMobHours,
  setMobWeekPreset,
  shiftMobHoursNav,
  onMobRangeSelectChange,
  handleGoogleAuthToggle,
  triggerGoogleSignIn,
  openPwaShareModal,
  closePwaShareModal,
  setPwaShareTarget,
  copyPwaLink,
  sharePwaNative,
  triggerPwaInstall,
  handleMobileInstallAction,
  downloadInstallPackage,
  downloadPwaManifest,
});

// === Bootstrap ===
async function bootstrap(): Promise<void> {
  // Keep mobile session persistent in localStorage across background/lock/WhatsApp switches until explicit logout
  const ssMobId = sessionStorage.getItem(MOB_KEY);
  if (ssMobId && !localStorage.getItem(MOB_KEY)) {
    localStorage.setItem(MOB_KEY, ssMobId);
  }

  const params = new URLSearchParams(window.location.search);
  const urlMode = params.get('mode');
  const savedLayout = (localStorage.getItem(LAYOUT_KEY) as LayoutMode) || 'both';

  if (urlMode === 'mobile' || window.innerWidth <= 900) {
    setLayout('mobile');
  } else {
    setLayout(savedLayout);
  }

  const t = todayStr();
  const m = currentMonthStr();
  const y = currentYearStr();

  const setDefault = (id: string, val: string) => {
    const el = $<HTMLInputElement>(id);
    if (el && !el.value) el.value = val;
  };
  setDefault('calMonth', m);
  setDefault('gpsDate', t);
  setDefault('mDate', t);
  setDefault('hMonth', m);
  setDefault('newEmpHireDate', t);
  setDefault('legHireDate', t);
  setDefault('legExitDate', t);
  setDefault('extFrom', `${m}-01`);
  setDefault('extTo', t);
  setDefault('expDate', t);
  setDefault('expFilterDay', t);
  setDefault('expFilterMonth', m);
  setDefault('expFilterYear', y);
  setDefault('expFilterFrom', `${m}-01`);
  setDefault('expFilterTo', t);
  setDefault('rankFrom', `${m}-01`);
  setDefault('rankTo', t);
  setDefault('rankMonth', m);
  setDefault('rankYear', y);

  renderLegalExtraRows();
  initPwaListeners();
  updateConnectionBadges();
  renderAll();
  if (localStorage.getItem(ADM_KEY) === '1') {
    openTab('portada');
  }
  startClock();

  // Wait for persistent local Firebase Auth state before attaching onAuthStateChanged
  await authPersistenceReady;

  onAuthStateChanged(auth, (user) => {
    authResolved = true;
    currentUser = user;
    if (user && user.emailVerified) {
      if (isBootstrappedEmail(user.email)) {
        isCloudAdmin = true;
      }
      updateConnectionBadges();
      void attachFirestoreListeners(user).then(() => {
        if (getActiveMobEmployee()) startGpsLoop();
      });
    } else {
      isCloudAdmin = false;
      detachListeners();
      stopGpsLoop();
      updateConnectionBadges();
      renderMobShell();
    }
  });

  // Smoothly refresh UI & clock when returning from background (WhatsApp / phone lock) without resetting session
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      updateConnectionBadges();
      renderMobShell();
      if (localStorage.getItem(ADM_KEY) === '1') renderHoy();
    }
  });

  const conn = await testConnection();
  if (!conn.online) {
    showToast(conn.message, 'err');
  }
}

void bootstrap();
