/** stg_cur -> human text (from Bambu Studio / ha-bambulab; P1 reports 255 when idle, X1 -1). */
export const STAGE_TEXT: Record<number, string> = {
  0: "打印中",
  1: "自动调平",
  2: "热床预热",
  3: "振动补偿（XY 扫频）",
  4: "更换耗材",
  5: "M400 暂停",
  6: "耗材用尽暂停",
  7: "喷头加热",
  8: "挤出校准",
  9: "扫描床面",
  10: "首层检测",
  11: "识别打印板类型",
  12: "校准微激光雷达",
  13: "回零",
  14: "清洁喷嘴",
  15: "检查挤出机温度",
  16: "用户暂停",
  17: "前盖脱落暂停",
  18: "校准微激光雷达",
  19: "校准挤出流量",
  20: "喷头温度异常暂停",
  21: "热床温度异常暂停",
  22: "退料",
  23: "跳步暂停",
  24: "进料",
  25: "电机噪音校准",
  26: "AMS 丢失暂停",
  27: "喉管风扇转速低暂停",
  28: "仓温控制错误暂停",
  29: "仓体冷却",
  30: "用户 G-code 暂停",
  31: "电机噪音展示",
  32: "喷嘴被耗材包裹暂停",
  33: "切刀错误暂停",
  34: "首层错误暂停",
  35: "喷嘴堵塞暂停",
  36: "校准前绝对精度检查",
  37: "绝对精度校准",
  38: "校准后绝对精度检查",
  39: "喷嘴偏移校准",
  40: "高温调平",
  41: "检查快拆",
  42: "检查门和盖",
  43: "激光校准",
  44: "检查平台",
  45: "检查鸟瞰相机位置",
  46: "校准鸟瞰相机",
  47: "调平阶段 1",
  48: "调平阶段 2",
  49: "仓体加热",
  50: "热床冷却",
  51: "打印校准线",
  52: "检查耗材",
  53: "校准实时相机",
  54: "等待热床温度",
  55: "检查耗材位置",
  56: "校准切刀模型偏移",
  57: "测量表面",
  58: "热预处理",
  59: "刀架回零",
  60: "校准相机偏移",
  61: "校准刀架位置",
  62: "热端取放测试",
  63: "等待仓温均衡",
  64: "准备热端",
  65: "校准喷嘴堆积检测",
  66: "净化仓内空气",
  67: "测量旋转附件",
  68: "移动工具头到排料槽上方",
  69: "喷嘴冷却",
  70: "移动工具头到热床中心",
  71: "圆弧拟合",
  72: "热端类型检测",
  73: "打印板对齐检测",
  74: "热床表面异物检测",
  75: "热床底部异物检测",
  76: "打印前预挤出",
  77: "准备 AMS",
  255: "空闲",
  [-1]: "空闲",
};

export const GCODE_STATE_TEXT: Record<string, string> = {
  IDLE: "空闲",
  RUNNING: "打印中",
  PAUSE: "已暂停",
  FINISH: "已完成",
  FAILED: "失败",
  PREPARE: "准备中",
  SLICING: "切片中",
  INIT: "初始化",
  OFFLINE: "离线",
  UNKNOWN: "未知",
};

export const SPEED_LEVEL_TEXT: Record<number, string> = { 1: "静音", 2: "标准", 3: "运动", 4: "狂暴" };

export const HMS_SEVERITY: Record<number, string> = { 1: "致命", 2: "严重", 3: "一般", 4: "提示" };
export const HMS_MODULE: Record<number, string> = { 0x05: "主板", 0x0c: "XCam", 0x07: "AMS", 0x08: "工具头", 0x03: "运动控制" };

/** Build the wiki code string "HMS_XXXX_XXXX_XXXX_XXXX" from an hms entry. */
export function hmsCode(attr: number, code: number): string {
  const hex = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
  const a = hex(attr);
  const c = hex(code);
  return `HMS_${a.slice(0, 4)}_${a.slice(4)}_${c.slice(0, 4)}_${c.slice(4)}`;
}
export function hmsWikiUrl(attr: number, code: number, lang = "zh"): string {
  const c = hmsCode(attr, code);
  return `https://wiki.bambulab.com/${lang}/x1/troubleshooting/hmscode/${c}`;
}
