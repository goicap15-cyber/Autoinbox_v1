const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { APP_DATA_ROOT } = require('./appDataRoot');

const MACHINE_FILE = path.join(APP_DATA_ROOT, 'machine_id.txt');
const MACHINE_HW_FILE = path.join(APP_DATA_ROOT, 'machine_hw.txt');
const LICENSE_CACHE_FILE = path.join(APP_DATA_ROOT, 'license.json');

let cachedMachineId = null;

function readOsHardwareGuid() {
  if (process.platform === 'win32') {
    try {
      const out = execSync(
        'reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500, windowsHide: true }
      );
      const m = String(out || '').match(/MachineGuid\s+REG_SZ\s+([^\r\n\s]+)/i);
      if (m && m[1]) return m[1].trim();
    } catch (_) {}
  }
  return '';
}

function computeHardwareFingerprint() {
  const hwGuid = readOsHardwareGuid();
  const cpus = os.cpus() || [];
  const cpuModel = cpus.length > 0 ? String(cpus[0].model || '').trim() : 'CPU';
  const raw = [
    process.platform,
    os.arch(),
    hwGuid || os.hostname(),
    os.hostname(),
    cpuModel,
    cpus.length,
  ].join('|');
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24).toUpperCase();
}

function getMachineId() {
  if (cachedMachineId) return cachedMachineId;

  const currentHw = computeHardwareFingerprint();
  let existingId = '';
  let savedHw = '';

  try {
    if (fs.existsSync(MACHINE_FILE)) {
      existingId = fs.readFileSync(MACHINE_FILE, 'utf8').trim();
    }
    if (fs.existsSync(MACHINE_HW_FILE)) {
      savedHw = fs.readFileSync(MACHINE_HW_FILE, 'utf8').trim();
    }
  } catch (_) {}

  // Keep existing machine_id on the SAME physical PC so current customers aren't logged out.
  // If AppData was copied to a DIFFERENT PC (savedHw !== currentHw), regenerate a new machine_id
  // and clear verifiedValid in license.json so the new PC must claim its own device slot.
  if (existingId && (!savedHw || savedHw === currentHw)) {
    if (!savedHw) {
      try {
        fs.mkdirSync(APP_DATA_ROOT, { recursive: true });
        fs.writeFileSync(MACHINE_HW_FILE, currentHw, 'utf8');
      } catch (_) {}
    }
    cachedMachineId = existingId;
    return cachedMachineId;
  }

  const cpus = os.cpus() || [];
  const cpuTag = (cpus.length > 0 ? cpus[0].model.replace(/\s+/g, '') : 'CPU').substring(0, 8).toUpperCase();
  const machineId = `MAC-${os.platform().toUpperCase()}-${cpuTag}-${currentHw.slice(0, 12)}`;

  try {
    fs.mkdirSync(APP_DATA_ROOT, { recursive: true });
    fs.writeFileSync(MACHINE_FILE, machineId, 'utf8');
    fs.writeFileSync(MACHINE_HW_FILE, currentHw, 'utf8');
    if (savedHw && savedHw !== currentHw && fs.existsSync(LICENSE_CACHE_FILE)) {
      const lic = JSON.parse(fs.readFileSync(LICENSE_CACHE_FILE, 'utf8')) || {};
      lic.verifiedValid = false;
      lic.verifiedAt = null;
      fs.writeFileSync(LICENSE_CACHE_FILE, JSON.stringify(lic), 'utf8');
    }
  } catch (_) {}

  cachedMachineId = machineId;
  return cachedMachineId;
}

module.exports = { getMachineId, computeHardwareFingerprint };
