import type { DeviceTaskRequest, TaskPriority } from "./protocol.js";

/** 带本机接收序号的待执行任务。 */
export interface QueuedDeviceTask {
  request: DeviceTaskRequest;
  sequence: number;
  enqueuedAt: number;
}

const PRIORITY_RANK: Record<TaskPriority, number> = {
  LOW: 0,
  NORMAL: 1,
  HIGH: 2,
};

/** 返回任务优先级的可比较数值。 */
export function priorityRank(priority: TaskPriority): number {
  return PRIORITY_RANK[priority];
}

/**
 * 仅判断旧协议抢占；IMMEDIATE 必须由调度器校验设备操作组和客户端生命周期。
 * @param incoming 待入队任务。
 * @param running 当前运行任务。
 * @param sideEffectCommitted 是否越过提交边界。
 * @returns 旧优先级规则是否允许抢占。
 */
export function canPreemptRunning(
  incoming: DeviceTaskRequest,
  running: DeviceTaskRequest,
  sideEffectCommitted = false,
): boolean {
  return (
    !incoming.mode &&
    !sideEffectCommitted &&
    incoming.preemptRunning &&
    priorityRank(incoming.priority) >= priorityRank(running.priority)
  );
}

/**
 * 保留已承诺的立即执行位，NEXT 插到其后，QUEUE 直接追加；旧任务仍按优先级和 FIFO 排序。
 * @param queue 就地更新的等待队列。
 * @param incoming 已通过准入检查的任务。
 * @returns 无返回值。
 */
export function insertQueuedTask(
  queue: QueuedDeviceTask[],
  incoming: QueuedDeviceTask,
): void {
  if (incoming.request.mode === "IMMEDIATE") {
    queue.unshift(incoming);
    return;
  }
  if (incoming.request.mode === "NEXT") {
    queue.splice(queue[0]?.request.mode === "IMMEDIATE" ? 1 : 0, 0, incoming);
    return;
  }
  if (incoming.request.mode === "QUEUE") {
    queue.push(incoming);
    return;
  }
  const index = queue.findIndex((queued) => {
    if (queued.request.mode === "IMMEDIATE" || queued.request.mode === "NEXT") return false;
    const rankDifference =
      priorityRank(incoming.request.priority) -
      priorityRank(queued.request.priority);
    return rankDifference > 0;
  });
  if (index < 0) queue.push(incoming);
  else queue.splice(index, 0, incoming);
}

/**
 * 为进入满队列的 HIGH 任务寻找淘汰目标。
 * 只淘汰旧协议更低优先级的任务，并选择最低优先级中等待最久的一项。
 * @param queue 当前等待队列。
 * @param incoming 待入队任务。
 * @returns 可淘汰任务下标，没有时为 -1。
 */
export function findHighPriorityEvictionIndex(
  queue: readonly QueuedDeviceTask[],
  incoming: DeviceTaskRequest,
): number {
  if (incoming.mode || incoming.priority !== "HIGH") return -1;
  const lower = queue
    .map((entry, index) => ({ entry, index }))
    .filter(
      ({ entry }) =>
        !entry.request.mode &&
        priorityRank(entry.request.priority) < priorityRank(incoming.priority),
    )
    .sort((left, right) => {
      const priorityDifference =
        priorityRank(left.entry.request.priority) -
        priorityRank(right.entry.request.priority);
      return priorityDifference || left.entry.sequence - right.entry.sequence;
    });
  return lower[0]?.index ?? -1;
}
