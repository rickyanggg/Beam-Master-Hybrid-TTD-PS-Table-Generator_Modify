
import { ICConfig, ArrayConfig, ScanRange, CalibrationMap, BeamTableRow, BeamMode, PortMappingMap } from '../types';

const C = 299792458.0; // m/s

const formatDeg = (val: number): string => {
  return parseFloat(val.toFixed(2)).toString() + 'deg';
};

/**
 * 輔助函數：生成掃描範圍點
 * 支援線性掃描 (start <= end) 與環狀掃描 (start > end)
 */
const generateRange = (start: number, end: number, step: number): number[] => {
  if (step <= 0) return [start];
  const pts: number[] = [];
  
  if (start <= end) {
    // 標準線性遞增
    for (let v = start; v <= end + 0.0001; v += step) {
      pts.push(v);
    }
  } else {
    // 環狀路徑 (例如 330 到 30)
    // 總跨距 = (360 - start) + end
    const totalDist = (360 - start) + end;
    let distCovered = 0;
    while (distCovered <= totalDist + 0.0001) {
      let val = (start + distCovered) % 360;
      // 確保數值在 0~360 之間 (處理負數 start)
      if (val < 0) val += 360;
      pts.push(val);
      distCovered += step;
    }
  }
  return pts;
};

/**
 * 計算特定方向的總增益 (陣列因子 * 單元場型)
 * 符合：X = r*sin(theta)*cos(phi), Y = r*sin(theta)*sin(phi), Z = r*cos(theta)
 */
export const getArrayFactorGain = (
  theta: number, 
  phi: number, 
  array: ArrayConfig, 
  betaX: number, 
  betaY: number, 
  k: number
): number => {
  let sumReal = 0;
  let sumImag = 0;

  // 1. 計算陣列因子 (Array Factor)
  for (let y = 0; y < array.ny; y++) {
    for (let x = 0; x < array.nx; x++) {
      const x_pos = (x - (array.nx - 1) / 2) * array.dx_mm * 1e-3;
      const y_pos = (y - (array.ny - 1) / 2) * array.dy_mm * 1e-3;

      const phase = k * (x_pos * Math.sin(theta) * Math.cos(phi) + y_pos * Math.sin(theta) * Math.sin(phi)) + 
                    (x_pos * betaX + y_pos * betaY);
      
      sumReal += Math.cos(phase);
      sumImag += Math.sin(phase);
    }
  }

  const af = Math.sqrt(sumReal**2 + sumImag**2) / (array.nx * array.ny);

  // 2. 導入單元場型 (Element Factor - Patch Antenna Model)
  const elementFactor = theta <= Math.PI / 2 ? Math.pow(Math.cos(theta), 1.2) : 0;

  // 總場強 = AF * EF
  const totalField = af * elementFactor;

  // 返回功率項，增加主瓣對比度
  return Math.pow(totalField, 1.5);
};

export const calculateBeamTable = (
  array: ArrayConfig,
  scan: ScanRange,
  ics: ICConfig[],
  ttdCal: CalibrationMap = {},
  psCal: CalibrationMap = {}
): BeamTableRow[] => {
  const f_hz = array.frequencyGHz * 1e9;
  const period_ps = (1.0 / f_hz) * 1e12;

  // 使用增強後的範圍生成器
  const range1 = generateRange(scan.azStart, scan.azEnd, scan.azStep);
  const range2 = generateRange(scan.elStart, scan.elEnd, scan.elStep);

  const all_data: BeamTableRow[] = [];

  for (const r1Val of range1) {
    for (const r2Val of range2) {
      let targetAz = 0;
      let targetEl = 0;
      let targetTheta = 0;
      let targetPhi = 0;

      if (scan.system === 'THETA_PHI') {
        targetPhi = r1Val;
        targetTheta = r2Val;
        targetAz = targetPhi;
        targetEl = 90 - targetTheta;
      } else {
        targetAz = r1Val;
        targetEl = r2Val;
        targetTheta = 90 - targetEl;
        targetPhi = targetAz;
      }

      const theta_t_rad = (Math.PI / 180) * targetTheta;
      const phi_t_rad = (Math.PI / 180) * targetPhi;

      const temp_grid: any[] = [];
      for (let y = 0; y < array.ny; y++) {
        for (let x = 0; x < array.nx; x++) {
          const x_pos = (x - (array.nx - 1) / 2) * array.dx_mm * 1e-3;
          const y_pos = (y - (array.ny - 1) / 2) * array.dy_mm * 1e-3;
          
          const path_diff = x_pos * Math.sin(theta_t_rad) * Math.cos(phi_t_rad) + 
                          y_pos * Math.sin(theta_t_rad) * Math.sin(phi_t_rad);
          
          const geo_time_sec = -path_diff / C;
          const cal_ttd = ttdCal[`${x},${y}`] || 0.0;
          const cal_ps = psCal[`${x},${y}`] || 0.0;
          
          const { elementsPerChip, mappingOrder, customMapping } = array.topology;
          let chipId = 0;
          let portId = 0;

          if (mappingOrder === 'CUSTOM' && customMapping && customMapping[`${x},${y}`]) {
            chipId = customMapping[`${x},${y}`].chipId;
            portId = customMapping[`${x},${y}`].portId;
          } else {
            let linearIdx = (mappingOrder === 'COL_MAJOR') ? (x * array.ny + y) : (y * array.nx + x);
            chipId = Math.floor(linearIdx / elementsPerChip);
            portId = linearIdx % elementsPerChip;
          }
          
          const antIdx = y * array.nx + x;

          temp_grid.push({
            x, y, 
            antIdx,
            chipId,
            portId,
            raw_sec: geo_time_sec, 
            cal_ttd,
            cal_ps
          });
        }
      }

      const min_sec = Math.min(...temp_grid.map(d => d.raw_sec));

      for (const item of temp_grid) {
        const theory_delay_ps = (item.raw_sec - min_sec) * 1e12;
        const theory_phase_deg = (theory_delay_ps * 1e-12 * f_hz * 360.0) % 360.0;
        
        const row: BeamTableRow = {
          "Target_Az": Number((targetAz % 360).toFixed(2)),
          "Target_El": Number(targetEl.toFixed(2)),
          "Target_Phi": Number((targetPhi % 360).toFixed(2)),
          "Target_Theta": Number(targetTheta.toFixed(2)),
          "Ant_Idx": item.antIdx,
          "HW_Chip_ID": item.chipId,
          "HW_Port_ID": item.portId,
          "Pos_X": item.x,
          "Pos_Y": item.y,
          "Cal_TTD_ps": item.cal_ttd,
          "Cal_PS_deg": formatDeg(item.cal_ps),
          "Theory_Delay_ps": Number(theory_delay_ps.toFixed(2)),
          "Theory_Phase_deg": formatDeg(theory_phase_deg)
        };

        for (const ic of ics) {
          if (ic.type === 'TTD') {
            let target_logic_ps = 0;
            if (array.mode !== 'PS_ONLY') {
              const combined_input = theory_delay_ps + item.cal_ttd;
              let adjusted = (ic.polarity === 'INVERTED') ? (ic.max - combined_input) : combined_input;
              adjusted += ic.offset;
              
              if (array.mode === 'HYBRID') {
                target_logic_ps = Math.max(0, Math.min(adjusted, ic.max));
              } else {
                target_logic_ps = adjusted % period_ps;
                if (target_logic_ps < 0) target_logic_ps += period_ps;
                if (target_logic_ps > ic.max) target_logic_ps = ic.max;
              }
            }
            const code = Math.round(target_logic_ps / ic.lsb);
            const actual = code * ic.lsb;
            row[`${ic.name}_Actual_ps`] = Number(actual.toFixed(3));
            row[`${ic.name}_Code_Dec`] = code;
            row[`${ic.name}_Code_Hex`] = `0x${code.toString(16).toUpperCase().padStart(2, '0')}`;
            row[`${ic.name}_Error_ps`] = Number((actual - target_logic_ps).toFixed(3));
          } else if (ic.type === 'PS') {
            let target_logic_deg = 0;
            if (array.mode !== 'TTD_ONLY') {
              const combined_input = (theory_phase_deg + item.cal_ps) % 360.0;
              let adjusted = (ic.polarity === 'INVERTED') ? (ic.max - combined_input) : combined_input;
              adjusted = (adjusted + ic.offset) % 360.0;
              if (adjusted < 0) adjusted += 360.0;
              target_logic_deg = Math.min(adjusted, ic.max);
            } else {
              target_logic_deg = item.cal_ps % 360.0;
            }
            const code = Math.round(target_logic_deg / ic.lsb);
            const actual = code * ic.lsb;
            row[`${ic.name}_Actual_deg`] = formatDeg(actual);
            row[`${ic.name}_Code_Dec`] = code;
            row[`${ic.name}_Code_Hex`] = `0x${code.toString(16).toUpperCase().padStart(2, '0')}`;
            row[`${ic.name}_Error_deg`] = formatDeg(actual - target_logic_deg);
          }
        }
        all_data.push(row);
      }
    }
  }

  return all_data;
};

export const parseCalibrationFile = async (file: File): Promise<CalibrationMap> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result as string;
      if (!text) return resolve({});
      const lines = text.split('\n');
      const map: CalibrationMap = {};
      const headers = lines[0].split(',').map(h => h.trim());
      const xIdx = headers.indexOf('X_Idx');
      const yIdx = headers.indexOf('Y_Idx');
      const valIdx = headers.findIndex(h => h === 'Cal_Delay_ps' || h === 'Cal_Phase_Deg' || h.includes('Value') || h.includes('Cal'));
      if (xIdx === -1 || yIdx === -1 || valIdx === -1) return resolve({});
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(',').map(c => c.trim());
        if (cols.length < 3) continue;
        const x = parseInt(cols[xIdx]);
        const y = parseInt(cols[yIdx]);
        const val = parseFloat(cols[valIdx]);
        if (!isNaN(x) && !isNaN(y) && !isNaN(val)) map[`${x},${y}`] = val;
      }
      resolve(map);
    };
    reader.onerror = reject;
    reader.readAsText(file);
  });
};

export const parseMappingFile = async (file: File): Promise<PortMappingMap> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result as string;
      if (!text) return resolve({});
      const lines = text.split('\n');
      const map: PortMappingMap = {};
      const headers = lines[0].split(',').map(h => h.trim());
      const xIdx = headers.indexOf('X_Idx');
      const yIdx = headers.indexOf('Y_Idx');
      const chipIdx = headers.indexOf('Chip_ID');
      const portIdx = headers.indexOf('Port_ID');
      if (xIdx === -1 || yIdx === -1 || chipIdx === -1 || portIdx === -1) return resolve({});
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(',').map(c => c.trim());
        if (cols.length < 4) continue;
        const x = parseInt(cols[xIdx]);
        const y = parseInt(cols[yIdx]);
        const chip = parseInt(cols[chipIdx]);
        const port = parseInt(cols[portIdx]);
        if (!isNaN(x) && !isNaN(y) && !isNaN(chip) && !isNaN(port)) {
          map[`${x},${y}`] = { chipId: chip, portId: port };
        }
      }
      resolve(map);
    };
    reader.onerror = reject;
    reader.readAsText(file);
  });
};
