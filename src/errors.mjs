// 桥接的业务拒绝。它们是调用方在当前状态下不能执行的请求，作为工具错误返回，不算故障；
// 日志与诊断只按类名区分，不依赖本文件以外的模块。

// 请求在当前状态下不能执行，例如前置条件不满足、请求 ID 冲突、宿主未就绪。
export class PlanRequestRejected extends Error {
  name = 'PlanRequestRejected';
}

// 这一刻没读到会话：读取逾时、撞上仍未返回的旧读取，或读取期间会话还在追加事件。它不说明会话出了问题，
// 宿主在工具作业启动时常卡住 2 秒以上。对账据此连续几轮不下结论；审核、续跑等调用方收到的是可重试的拒绝。
export class SessionObservationDelayed extends PlanRequestRejected {
  name = 'SessionObservationDelayed';
}
