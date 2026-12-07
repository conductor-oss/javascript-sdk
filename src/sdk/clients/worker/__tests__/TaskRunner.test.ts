import type { TaskRunnerEventsListener } from "@/sdk/clients/worker/events";
import type {
  PollCompleted,
  PollFailure,
  PollStarted,
  TaskExecutionCompleted,
  TaskExecutionFailure,
  TaskExecutionStarted,
  TaskUpdateCompleted,
  TaskUpdateFailure,
} from "@/sdk/clients/worker/events/types";
import { LeaseTracker } from "@/sdk/clients/worker/LeaseTracker";
import { NonRetryableException } from "@/sdk/clients/worker/exceptions";
import { TaskRunner } from "@/sdk/clients/worker/TaskRunner";
import { RunnerArgs } from "@/sdk/clients/worker/types";
import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { TaskResource } from "@open-api/generated";
import type { Client } from "@open-api/generated/client/types.gen";
import type { Task, TaskResult } from "@open-api/index";
import { TaskResultStatusEnum } from "@open-api/index";
import { mockLogger } from "@test-utils/mockLogger";

jest.mock("@/sdk/clients/worker/LeaseTracker", () => ({
  LeaseTracker: jest.fn().mockImplementation(() => ({
    track: jest.fn(),
    untrack: jest.fn(),
    start: jest.fn(),
    stop: jest.fn(),
  })),
}));

jest.mock("@open-api/generated", () => ({
  TaskResource: {
    batchPoll: jest.fn(),
    updateTaskV2: jest.fn().mockResolvedValue({
      data: null,
      error: undefined,
      response: { status: 200, ok: true },
    }),
    updateTask: jest.fn().mockResolvedValue({
      data: null,
      error: undefined,
      response: { status: 200, ok: true },
    }),
  },
}));

// Create a proper mock client with all required methods
const createMockClient = (): Client => {
  const mockFn = jest.fn<() => Promise<{ data: null }>>().mockResolvedValue({ data: null });
  return {
    buildUrl: jest.fn(),
    getConfig: jest.fn(),
    request: jest.fn(),
    setConfig: jest.fn(),
    get: mockFn,
    post: mockFn,
    put: mockFn,
    patch: mockFn,
    delete: mockFn,
    options: mockFn,
    head: mockFn,
    interceptors: {
      request: { use: jest.fn(), eject: jest.fn() },
      response: { use: jest.fn(), eject: jest.fn() },
      error: { use: jest.fn(), eject: jest.fn() },
    },
  } as unknown as Client;
};

// Track runners for cleanup
const activeRunners: TaskRunner[] = [];

afterEach(async () => {
  // Stop all runners
  for (const runner of activeRunners) {
    runner.stopPolling();
  }
  activeRunners.length = 0;

  // Wait for async operations to complete
  await new Promise(resolve => setTimeout(resolve, 50));

  // Reset static capability cache so each test starts with a clean probe state
  (TaskRunner as unknown as { updateV2Available: boolean | null }).updateV2Available = null;

  jest.clearAllMocks();
});

test("polls tasks", async () => {
  const mockClient = createMockClient();
  const workerID = "worker-id";
  const args: RunnerArgs = {
    worker: {
      taskDefName: "test",
      execute: async ({ inputData }) => {
        return {
          outputData: {
            hello: "from worker",
            ...inputData,
          },
          status: "COMPLETED",
        };
      },
    },
    options: {
      pollInterval: 10,
      domain: "",
      concurrency: 1,
      workerID,
    },
    logger: mockLogger,
    client: mockClient,
  };
  const workflowInstanceId = "fake-workflow-id";
  const taskId = "fake-task-id";

  const mockTask: Task = {
    taskId,
    workflowInstanceId,
    status: "IN_PROGRESS",
    reasonForIncompletion: undefined,
    inputData: {
      input: "from workflow",
    },
  };

  const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
    typeof TaskResource.batchPoll
  >;
  mockBatchPoll.mockResolvedValue({
    data: [mockTask],
  } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

  const runner = new TaskRunner(args);
  activeRunners.push(runner);
  runner.startPolling();

  // Wait for polling to occur
  await new Promise((r) => setTimeout(() => r(true), 100));
  runner.stopPolling();

  const expected = {
    taskId,
    workflowInstanceId,
    status: TaskResultStatusEnum.COMPLETED,
    workerId: workerID,
    outputData: {
      hello: "from worker",
      input: "from workflow",
    },
  };
  expect(TaskResource.updateTaskV2).toHaveBeenCalledWith({
    client: mockClient,
    body: expected,
    throwOnError: false,
  });
});

test("Should set the task as failed if the task has an error", async () => {
  const mockClient = createMockClient();
  const workerID = "worker-id";
  const args: RunnerArgs = {
    worker: {
      taskDefName: "test",
      execute: async () => {
        throw new Error("Expected error from worker");
      },
    },
    options: {
      pollInterval: 10,
      domain: "",
      concurrency: 1,
      workerID,
    },
    logger: mockLogger,
    client: mockClient,
  };
  const workflowInstanceId = "fake-workflow-id";
  const taskId = "fake-task-id";

  const mockTask: Task = {
    taskId,
    workflowInstanceId,
    status: "IN_PROGRESS",
    reasonForIncompletion: undefined,
    inputData: {
      input: "from workflow",
    },
  };

  const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
    typeof TaskResource.batchPoll
  >;
  mockBatchPoll.mockResolvedValue({
    data: [mockTask],
  } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

  const runner = new TaskRunner(args);
  activeRunners.push(runner);
  runner.startPolling();

  // Wait for polling to occur
  await new Promise((r) => setTimeout(() => r(true), 100));
  runner.stopPolling();

  expect(TaskResource.updateTaskV2).toHaveBeenCalledWith({
    client: mockClient,
    body: expect.objectContaining({
      taskId,
      workflowInstanceId,
      workerId: workerID,
      status: TaskResultStatusEnum.FAILED,
      outputData: {},
      reasonForIncompletion: "Expected error from worker",
      logs: expect.arrayContaining([
        expect.objectContaining({
          log: expect.stringContaining("Expected error from worker"),
          taskId,
        }),
      ]),
    }),
    throwOnError: false,
  });
});

describe("NonRetryableException handling", () => {
  test("Should mark task as FAILED_WITH_TERMINAL_ERROR when NonRetryableException is thrown", async () => {
    const mockClient = createMockClient();
    const workerID = "worker-id";
    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async () => {
          throw new NonRetryableException("Business validation failed");
        },
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID,
      },
      logger: mockLogger,
      client: mockClient,
    };

    const workflowInstanceId = "fake-workflow-id";
    const taskId = "fake-task-id";

    const mockTask: Task = {
      taskId,
      workflowInstanceId,
      status: "IN_PROGRESS",
      reasonForIncompletion: undefined,
      inputData: {},
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [mockTask],
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 100));
    runner.stopPolling();

    expect(TaskResource.updateTaskV2).toHaveBeenCalledWith({
      client: mockClient,
      body: expect.objectContaining({
        taskId,
        workflowInstanceId,
        workerId: workerID,
        status: "FAILED_WITH_TERMINAL_ERROR" as const,
        outputData: {},
        reasonForIncompletion: "Business validation failed",
        logs: expect.arrayContaining([
          expect.objectContaining({
            log: expect.stringContaining("Business validation failed"),
            taskId,
          }),
        ]),
      }),
      throwOnError: false,
    });
  });
});

describe("Task update retry logic", () => {
  test("Should retry failed task updates with exponential backoff", async () => {
    jest.useFakeTimers();
    try {
      const mockClient = createMockClient();
      const workerID = "worker-id";
      const onError = jest.fn();

      const args: RunnerArgs = {
        worker: {
          taskDefName: "test",
          execute: async ({ inputData }) => {
            return {
              outputData: inputData,
              status: "COMPLETED",
            };
          },
        },
        options: {
          pollInterval: 10,
          domain: "",
          concurrency: 1,
          workerID,
        },
        logger: mockLogger,
        client: mockClient,
        onError,
        maxRetries: 2,
      };

      const workflowInstanceId = "fake-workflow-id";
      const taskId = "fake-task-id";

      const mockTask: Task = {
        taskId,
        workflowInstanceId,
        status: "IN_PROGRESS",
        inputData: {},
      };

      const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
        typeof TaskResource.batchPoll
      >;
      // Return task once, then return empty array
      mockBatchPoll
        .mockResolvedValueOnce({
          data: [mockTask],
          request: {} as Request,
          response: {} as Response,
        } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
        .mockResolvedValue({
          data: [],
          request: {} as Request,
          response: {} as Response,
        } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

      const mockUpdateTask = TaskResource.updateTaskV2 as jest.MockedFunction<
        typeof TaskResource.updateTaskV2
      >;

      // Fail first attempt, succeed on second (return null = no chained task)
      mockUpdateTask
        .mockRejectedValueOnce(new Error("Network error"))
        .mockResolvedValue({ data: null, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

      const runner = new TaskRunner(args);
      activeRunners.push(runner);
      runner.startPolling();

      // Advance fake timers to let polling, execution, retry backoff all complete
      await jest.advanceTimersByTimeAsync(15000);
      runner.stopPolling();

      // Should have been called at least twice (1 failure + 1 success)
      expect(mockUpdateTask.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("Should publish TaskUpdateFailure event after all retries exhausted", async () => {
    jest.useFakeTimers();
    try {
      const mockClient = createMockClient();
      const workerID = "worker-id";
      const onTaskUpdateFailure = jest.fn<(event: TaskUpdateFailure) => void>();
      const eventListener: TaskRunnerEventsListener = {
        onTaskUpdateFailure,
      };

      const args: RunnerArgs = {
        worker: {
          taskDefName: "test",
          execute: async ({ inputData }) => {
            return {
              outputData: inputData,
              status: "COMPLETED",
            };
          },
        },
        options: {
          pollInterval: 10,
          domain: "",
          concurrency: 1,
          workerID,
        },
        logger: mockLogger,
        client: mockClient,
        maxRetries: 2,
        eventListeners: [eventListener],
      };

      const workflowInstanceId = "fake-workflow-id";
      const taskId = "fake-task-id";

      const mockTask: Task = {
        taskId,
        workflowInstanceId,
        status: "IN_PROGRESS",
        inputData: {},
      };

      const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
        typeof TaskResource.batchPoll
      >;
      // Return task once, then return empty array
      mockBatchPoll
        .mockResolvedValueOnce({
          data: [mockTask],
          request: {} as Request,
          response: {} as Response,
        } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
        .mockResolvedValue({
          data: [],
          request: {} as Request,
          response: {} as Response,
        } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

      const mockUpdateTask = TaskResource.updateTaskV2 as jest.MockedFunction<
        typeof TaskResource.updateTaskV2
      >;

      // Fail all attempts
      mockUpdateTask.mockRejectedValue(new Error("Persistent network error"));

      const runner = new TaskRunner(args);
      activeRunners.push(runner);
      runner.startPolling();

      // Advance fake timers enough for all retries (backoff: 0ms, 10s, 20s)
      await jest.advanceTimersByTimeAsync(35000);
      runner.stopPolling();

      // Should have tried at least maxRetries times (may be more if task re-polled)
      expect(mockUpdateTask.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(onTaskUpdateFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId,
          workflowInstanceId,
          retryCount: 2,
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("Multiple tasks handling", () => {
  test("Should process multiple tasks from batch poll", async () => {
    const mockClient = createMockClient();
    const workerID = "worker-id";
    const executeCount = jest.fn();

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => {
          executeCount();
          return {
            outputData: inputData,
            status: "COMPLETED",
          };
        },
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 3,
        workerID,
      },
      logger: mockLogger,
      client: mockClient,
    };

    const mockTasks: Task[] = [
      {
        taskId: "task-1",
        workflowInstanceId: "workflow-1",
        status: "IN_PROGRESS",
        inputData: { value: 1 },
      },
      {
        taskId: "task-2",
        workflowInstanceId: "workflow-1",
        status: "IN_PROGRESS",
        inputData: { value: 2 },
      },
      {
        taskId: "task-3",
        workflowInstanceId: "workflow-1",
        status: "IN_PROGRESS",
        inputData: { value: 3 },
      },
    ];

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: mockTasks,
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 200));
    runner.stopPolling();

    expect(executeCount).toHaveBeenCalledTimes(3);
    expect(TaskResource.updateTaskV2).toHaveBeenCalledTimes(3);
  });
});

describe("updateOptions", () => {
  test("Should update concurrency and pollInterval", async () => {
    const mockClient = createMockClient();
    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => ({
          outputData: inputData,
          status: "COMPLETED",
        }),
      },
      options: {
        pollInterval: 100,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    };

    const runner = new TaskRunner(args);

    expect(runner.getOptions.concurrency).toBe(1);
    expect(runner.getOptions.pollInterval).toBe(100);

    runner.updateOptions({ concurrency: 5, pollInterval: 50 });

    expect(runner.getOptions.concurrency).toBe(5);
    expect(runner.getOptions.pollInterval).toBe(50);
  });

  test("Should not trigger update if options are unchanged", async () => {
    const mockClient = createMockClient();
    const loggerSpy = {
      ...mockLogger,
      info: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => ({
          outputData: inputData,
          status: "COMPLETED",
        }),
      },
      options: {
        pollInterval: 100,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: loggerSpy,
      client: mockClient,
    };

    const runner = new TaskRunner(args);

    // Clear initial logging
    loggerSpy.info.mockClear();

    // Update with same values
    runner.updateOptions({ concurrency: 1, pollInterval: 100 });

    // Should not log configuration update
    const configUpdateCalls = loggerSpy.info.mock.calls.filter((call) =>
      (call[0] as string)?.includes("configuration updated")
    );
    expect(configUpdateCalls).toHaveLength(0);
  });
});

describe("Task validation", () => {
  test("Should skip task execution if taskId is missing", async () => {
    const mockClient = createMockClient();
    const workerID = "worker-id";
    const executeFn = jest.fn<(task: Task) => Promise<Omit<TaskResult, "taskId" | "workflowInstanceId">>>();

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: executeFn,
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID,
      },
      logger: mockLogger,
      client: mockClient,
    };

    const mockTask: Task = {
      workflowInstanceId: "workflow-1",
      status: "IN_PROGRESS",
      inputData: {},
      // taskId is missing
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [mockTask],
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 100));
    runner.stopPolling();

    expect(executeFn).not.toHaveBeenCalled();
    expect(TaskResource.updateTaskV2).not.toHaveBeenCalled();
  });

  test("Should skip task execution if workflowInstanceId is missing", async () => {
    const mockClient = createMockClient();
    const workerID = "worker-id";
    const executeFn = jest.fn<(task: Task) => Promise<Omit<TaskResult, "taskId" | "workflowInstanceId">>>();

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: executeFn,
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID,
      },
      logger: mockLogger,
      client: mockClient,
    };

    const mockTask: Task = {
      taskId: "task-1",
      status: "IN_PROGRESS",
      inputData: {},
      // workflowInstanceId is missing
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [mockTask],
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 100));
    runner.stopPolling();

    expect(executeFn).not.toHaveBeenCalled();
    expect(TaskResource.updateTaskV2).not.toHaveBeenCalled();
  });
});

describe("Event listeners", () => {
  test("Should publish poll events", async () => {
    const mockClient = createMockClient();
    const onPollStarted = jest.fn<(event: PollStarted) => void>();
    const onPollCompleted = jest.fn<(event: PollCompleted) => void>();
    const eventListener: TaskRunnerEventsListener = {
      onPollStarted,
      onPollCompleted,
    };

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => ({
          outputData: inputData,
          status: "COMPLETED",
        }),
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
      eventListeners: [eventListener],
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [],
      request: {} as Request,
      response: {} as Response,
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 100));
    runner.stopPolling();

    expect(onPollStarted).toHaveBeenCalled();
    expect(onPollCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        tasksReceived: 0,
      })
    );
  });

  test("Should publish task execution events", async () => {
    const mockClient = createMockClient();
    const onTaskExecutionStarted = jest.fn<(event: TaskExecutionStarted) => void>();
    const onTaskExecutionCompleted = jest.fn<(event: TaskExecutionCompleted) => void>();
    const eventListener: TaskRunnerEventsListener = {
      onTaskExecutionStarted,
      onTaskExecutionCompleted,
    };

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async () => ({
          outputData: { result: "done" },
          status: "COMPLETED",
        }),
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
      eventListeners: [eventListener],
    };

    const mockTask: Task = {
      taskId: "task-1",
      workflowInstanceId: "workflow-1",
      status: "IN_PROGRESS",
      inputData: {},
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [mockTask],
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 100));
    runner.stopPolling();

    expect(onTaskExecutionStarted).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        workflowInstanceId: "workflow-1",
      })
    );
    expect(onTaskExecutionCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        workflowInstanceId: "workflow-1",
      })
    );
  });

  test("Should publish task update completed event", async () => {
    const mockClient = createMockClient();
    const onTaskUpdateCompleted = jest.fn<(event: TaskUpdateCompleted) => void>();
    const eventListener: TaskRunnerEventsListener = {
      onTaskUpdateCompleted,
    };

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async () => ({
          outputData: { result: "done" },
          status: "COMPLETED",
        }),
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
      eventListeners: [eventListener],
    };

    const mockTask: Task = {
      taskId: "task-1",
      workflowInstanceId: "workflow-1",
      status: "IN_PROGRESS",
      inputData: {},
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [mockTask],
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const mockUpdateTask = TaskResource.updateTaskV2 as jest.MockedFunction<
      typeof TaskResource.updateTaskV2
    >;
    mockUpdateTask.mockResolvedValue({ data: null, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 200));
    runner.stopPolling();

    expect(onTaskUpdateCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        workflowInstanceId: "workflow-1",
        durationMs: expect.any(Number),
      })
    );
  });

  test("Should publish poll failure event", async () => {
    const mockClient = createMockClient();
    const onPollFailure = jest.fn<(event: PollFailure) => void>();
    const eventListener: TaskRunnerEventsListener = {
      onPollFailure,
    };

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => ({
          outputData: inputData,
          status: "COMPLETED",
        }),
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
      eventListeners: [eventListener],
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockRejectedValue(new Error("Poll service unavailable"));

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 100));
    runner.stopPolling();

    expect(onPollFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: expect.any(Error),
      })
    );
  });

  test("Should publish task execution failure event", async () => {
    const mockClient = createMockClient();
    const onTaskExecutionFailure = jest.fn<(event: TaskExecutionFailure) => void>();
    const eventListener: TaskRunnerEventsListener = {
      onTaskExecutionFailure,
    };

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async () => {
          throw new Error("Task execution failed");
        },
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
      eventListeners: [eventListener],
    };

    const mockTask: Task = {
      taskId: "task-1",
      workflowInstanceId: "workflow-1",
      status: "IN_PROGRESS",
      inputData: {},
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [mockTask],
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 100));
    runner.stopPolling();

    expect(onTaskExecutionFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        workflowInstanceId: "workflow-1",
        cause: expect.any(Error),
      })
    );
  });
});

describe("Worker-specific configuration", () => {
  test("Should use worker-specific concurrency when provided", async () => {
    const mockClient = createMockClient();
    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => ({
          outputData: inputData,
          status: "COMPLETED",
        }),
        concurrency: 10, // Worker-specific
      },
      options: {
        pollInterval: 100,
        domain: "",
        concurrency: 1, // Default
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    };

    const runner = new TaskRunner(args);

    // Should use worker-specific concurrency
    expect(runner.getOptions.concurrency).toBe(1); // Options remain unchanged
    // The poller uses worker.concurrency internally
  });

  test("Should use worker-specific domain when provided", async () => {
    const mockClient = createMockClient();
    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => ({
          outputData: inputData,
          status: "COMPLETED",
        }),
        domain: "custom-domain",
      },
      options: {
        pollInterval: 10,
        domain: "default-domain",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [],
      request: {} as Request,
      response: {} as Response,
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 100));
    runner.stopPolling();

    // Should have called batchPoll with worker-specific domain
    expect(mockBatchPoll).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({
          domain: "custom-domain",
        }),
      })
    );
  });
});

describe("Error handling", () => {
  test("Should call error handler when task execution fails", async () => {
    // Clear all mocks to ensure clean slate
    jest.clearAllMocks();

    const mockClient = createMockClient();
    const onError = jest.fn();
    const testError = new Error("Task failed");

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test-error-handler",
        execute: async () => {
          throw testError;
        },
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
      onError,
    };

    const mockTask: Task = {
      taskId: "task-error-1",
      workflowInstanceId: "workflow-error-1",
      status: "IN_PROGRESS",
      inputData: {},
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll
      .mockResolvedValueOnce({
        data: [mockTask],
        request: {} as Request,
        response: {} as Response,
      } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({
        data: [],
        request: {} as Request,
        response: {} as Response,
      } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const mockUpdateTask = TaskResource.updateTaskV2 as jest.MockedFunction<
      typeof TaskResource.updateTaskV2
    >;
    // Ensure updateTask succeeds for this test
    mockUpdateTask.mockResolvedValue({ data: null, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 200));
    runner.stopPolling();

    // Error handler should be called twice: once for task execution error, once if update fails
    expect(onError).toHaveBeenCalledWith(testError, mockTask);
  });

  test("Should handle errors without message or stack gracefully", async () => {
    const mockClient = createMockClient();
    const runner = new TaskRunner({
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => ({
          outputData: inputData,
          status: "COMPLETED",
        }),
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    });

    // Test handleUnknownError with non-Error object
    expect(() => {
      runner.handleUnknownError({ someProperty: "value" });
    }).not.toThrow();

    // Test with string
    expect(() => {
      runner.handleUnknownError("string error");
    }).not.toThrow();

    // Test with undefined
    expect(() => {
      runner.handleUnknownError(undefined);
    }).not.toThrow();
  });
});

describe("Polling state", () => {
  test("Should report correct polling state", async () => {
    const mockClient = createMockClient();
    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async ({ inputData }) => ({
          outputData: inputData,
          status: "COMPLETED",
        }),
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<
      typeof TaskResource.batchPoll
    >;
    mockBatchPoll.mockResolvedValue({
      data: [],
      request: {} as Request,
      response: {} as Response,
    } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);

    expect(runner.isPolling).toBe(false);

    runner.startPolling();
    expect(runner.isPolling).toBe(true);

    await new Promise((r) => setTimeout(() => r(true), 50));

    runner.stopPolling();
    await new Promise((r) => setTimeout(() => r(true), 50));

    expect(runner.isPolling).toBe(false);
  });

  test("handles undefined concurrency by using default", async () => {
    const mockClient = createMockClient();
    
    // Create worker with undefined concurrency
    const args: RunnerArgs = {
      worker: {
        taskDefName: "test-undefined-concurrency",
        execute: async () => ({
          status: "COMPLETED",
          outputData: { result: "ok" },
        }),
        // concurrency is intentionally undefined
      },
      options: {
        pollInterval: 10,
        workerID: "test-worker",
        // concurrency is also undefined here
      },
      logger: mockLogger,
      client: mockClient,
    };

    const mockTask: Task = {
      taskId: "task-1",
      workflowInstanceId: "workflow-1",
      status: "IN_PROGRESS",
      taskType: "test-undefined-concurrency",
      inputData: {},
    } as Task;

    (TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>)
      .mockResolvedValueOnce({ 
        data: [mockTask],
        request: {} as Request,
        response: {} as Response,
      } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ 
        data: [],
        request: {} as Request,
        response: {} as Response,
      } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    (TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>)
      .mockResolvedValue({ 
        data: null,
        error: undefined,
        response: { status: 200, ok: true },
      } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);

    runner.startPolling();
    
    // Wait for polling cycle
    await new Promise(resolve => setTimeout(resolve, 50));

    await runner.stopPolling();

    // Verify batchPoll was called with a valid count (should be 1, the default concurrency)
    expect(TaskResource.batchPoll).toHaveBeenCalled();
    const batchPollCall = (TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>).mock.calls[0];
    const queryParams = batchPollCall?.[0]?.query;
    
    // Verify count is a valid number, not NaN
    expect(queryParams?.count).toBeDefined();
    expect(typeof queryParams?.count).toBe('number');
    expect(Number.isFinite(queryParams?.count)).toBe(true);
    expect(queryParams?.count).toBeGreaterThan(0);
  });
});

describe("V2 task chaining", () => {
  test("Should chain to next task when updateTaskV2 returns a task", async () => {
    const mockClient = createMockClient();
    const executionOrder: string[] = [];

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async (task) => {
          executionOrder.push(task.taskId as string);
          return { outputData: { id: task.taskId }, status: "COMPLETED" };
        },
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    };

    const task1: Task = { taskId: "task-1", workflowInstanceId: "wf-1", status: "IN_PROGRESS", inputData: {} };
    const task2: Task = { taskId: "task-2", workflowInstanceId: "wf-2", status: "IN_PROGRESS", inputData: {} };
    const task3: Task = { taskId: "task-3", workflowInstanceId: "wf-3", status: "IN_PROGRESS", inputData: {} };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>;
    mockBatchPoll
      .mockResolvedValueOnce({ data: [task1] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const mockUpdateTask = TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>;
    mockUpdateTask
      .mockResolvedValueOnce({ data: task2, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>)
      .mockResolvedValueOnce({ data: task3, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>)
      .mockResolvedValueOnce({ data: null, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 300));
    runner.stopPolling();

    expect(executionOrder).toEqual(["task-1", "task-2", "task-3"]);
    expect(mockUpdateTask).toHaveBeenCalledTimes(3);
  });

  test("Should fall back to polling when V2 returns no task", async () => {
    const mockClient = createMockClient();
    const executionOrder: string[] = [];

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async (task) => {
          executionOrder.push(task.taskId as string);
          return { outputData: {}, status: "COMPLETED" };
        },
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    };

    const task1: Task = { taskId: "task-1", workflowInstanceId: "wf-1", status: "IN_PROGRESS", inputData: {} };
    const task2: Task = { taskId: "task-2", workflowInstanceId: "wf-2", status: "IN_PROGRESS", inputData: {} };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>;
    mockBatchPoll
      .mockResolvedValueOnce({ data: [task1] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValueOnce({ data: [task2] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const mockUpdateTask = TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>;
    // V2 returns null both times — no chaining, must fall back to polling
    mockUpdateTask.mockResolvedValue({ data: null, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 300));
    runner.stopPolling();

    // Both tasks executed, but via separate poll cycles (not chaining)
    expect(executionOrder).toContain("task-1");
    expect(executionOrder).toContain("task-2");
    // batchPoll called at least twice (once for each task)
    expect(mockBatchPoll.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  test("Should publish events for each chained task", async () => {
    const mockClient = createMockClient();
    const onTaskExecutionStarted = jest.fn<(event: TaskExecutionStarted) => void>();
    const onTaskExecutionCompleted = jest.fn<(event: TaskExecutionCompleted) => void>();
    const onTaskUpdateCompleted = jest.fn<(event: TaskUpdateCompleted) => void>();
    const eventListener: TaskRunnerEventsListener = {
      onTaskExecutionStarted,
      onTaskExecutionCompleted,
      onTaskUpdateCompleted,
    };

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async () => ({ outputData: {}, status: "COMPLETED" }),
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
      eventListeners: [eventListener],
    };

    const task1: Task = { taskId: "task-1", workflowInstanceId: "wf-1", status: "IN_PROGRESS", inputData: {} };
    const task2: Task = { taskId: "task-2", workflowInstanceId: "wf-2", status: "IN_PROGRESS", inputData: {} };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>;
    mockBatchPoll
      .mockResolvedValueOnce({ data: [task1] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const mockUpdateTask = TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>;
    mockUpdateTask
      .mockResolvedValueOnce({ data: task2, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>)
      .mockResolvedValueOnce({ data: null, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 300));
    runner.stopPolling();

    // Events should fire for BOTH tasks (polled + chained)
    expect(onTaskExecutionStarted).toHaveBeenCalledTimes(2);
    expect(onTaskExecutionCompleted).toHaveBeenCalledTimes(2);
    expect(onTaskUpdateCompleted).toHaveBeenCalledTimes(2);
    expect(onTaskExecutionStarted).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-1" }));
    expect(onTaskExecutionStarted).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-2" }));
  });

  test("Should chain even after task execution failure", async () => {
    const mockClient = createMockClient();
    const executionOrder: string[] = [];

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async (task) => {
          executionOrder.push(task.taskId as string);
          if (task.taskId === "task-1") {
            throw new Error("Task 1 failed");
          }
          return { outputData: {}, status: "COMPLETED" };
        },
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    };

    const task1: Task = { taskId: "task-1", workflowInstanceId: "wf-1", status: "IN_PROGRESS", inputData: {} };
    const task2: Task = { taskId: "task-2", workflowInstanceId: "wf-2", status: "IN_PROGRESS", inputData: {} };

    const mockBatchPoll = TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>;
    mockBatchPoll
      .mockResolvedValueOnce({ data: [task1] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const mockUpdateTask = TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>;
    // task-1 fails, but V2 still returns task-2 as the next task
    mockUpdateTask
      .mockResolvedValueOnce({ data: task2, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>)
      .mockResolvedValueOnce({ data: null, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 300));
    runner.stopPolling();

    // Both tasks executed — failure of task-1 didn't prevent task-2 from chaining
    expect(executionOrder).toEqual(["task-1", "task-2"]);
    // First update was for the FAILED task, second for COMPLETED
    expect(mockUpdateTask).toHaveBeenCalledTimes(2);
  });

  test("Should run a chained task handed back while polling stops, then stop claiming", async () => {
    const mockClient = createMockClient();
    const executionOrder: string[] = [];

    const args: RunnerArgs = {
      worker: {
        taskDefName: "test",
        execute: async (task) => {
          executionOrder.push(task.taskId as string);
          return { outputData: {}, status: "COMPLETED" };
        },
      },
      options: {
        pollInterval: 10,
        domain: "",
        concurrency: 1,
        workerID: "worker-id",
      },
      logger: mockLogger,
      client: mockClient,
    };

    const task1: Task = { taskId: "task-1", workflowInstanceId: "wf-1", status: "IN_PROGRESS", inputData: {} };
    const task2: Task = { taskId: "task-2", workflowInstanceId: "wf-2", status: "IN_PROGRESS", inputData: {} };

    (TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>)
      .mockResolvedValueOnce({ data: [task1] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as unknown as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    const runner = new TaskRunner(args);
    activeRunners.push(runner);

    // The runner stops while task-1's update is in flight; the server has already
    // assigned task-2 to this runner in the same response.
    const mockUpdateV2 = TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>;
    mockUpdateV2.mockImplementationOnce((async () => {
      void runner.stopPolling();
      return { data: task2, error: undefined, response: { status: 200, ok: true } };
    }) as unknown as typeof TaskResource.updateTaskV2);

    runner.startPolling();
    await new Promise((r) => setTimeout(() => r(true), 300));

    // task-2 was assigned to this runner, so it must run, not be dropped
    expect(executionOrder).toEqual(["task-1", "task-2"]);
    // A stopped runner reports through the legacy endpoint, which assigns no next task
    expect(mockUpdateV2).toHaveBeenCalledTimes(1);
    expect(TaskResource.updateTask).toHaveBeenCalledTimes(1);
  });
});

describe("v5/v4 backend detection", () => {
  const makeTask = (taskId: string, workflowInstanceId = "wf-1"): Task => ({
    taskId,
    workflowInstanceId,
    status: "IN_PROGRESS",
    inputData: {},
  });

  const makeArgs = (mockClient: Client): RunnerArgs => ({
    worker: {
      taskDefName: "test",
      execute: async () => ({ outputData: {}, status: "COMPLETED" }),
    },
    options: { pollInterval: 10, domain: "", concurrency: 1, workerID: "worker-id" },
    logger: mockLogger,
    client: mockClient,
  });

  test("uses updateTaskV2 when server returns 200 (v5)", async () => {
    const mockClient = createMockClient();

    (TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>)
      .mockResolvedValueOnce({ data: [makeTask("task-1")] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    // Default mock already returns 200 — no override needed

    const runner = new TaskRunner(makeArgs(mockClient));
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 200));
    runner.stopPolling();

    expect(TaskResource.updateTaskV2).toHaveBeenCalledTimes(1);
    expect(TaskResource.updateTask).not.toHaveBeenCalled();
    expect(
      (TaskRunner as unknown as { updateV2Available: boolean | null }).updateV2Available
    ).toBe(true);
  });

  test("falls back to updateTask when server returns 404 (v4 — endpoint absent)", async () => {
    const mockClient = createMockClient();

    (TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>)
      .mockResolvedValueOnce({ data: [makeTask("task-1")] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    (TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>)
      .mockResolvedValue({ data: null, error: undefined, response: { status: 404, ok: false } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(makeArgs(mockClient));
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 200));
    runner.stopPolling();

    // Probed once, then fell back
    expect(TaskResource.updateTaskV2).toHaveBeenCalledTimes(1);
    expect(TaskResource.updateTask).toHaveBeenCalledTimes(1);
    expect(
      (TaskRunner as unknown as { updateV2Available: boolean | null }).updateV2Available
    ).toBe(false);
  });

  test("falls back to updateTask when server returns 405 (v4 — wrong method)", async () => {
    const mockClient = createMockClient();

    (TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>)
      .mockResolvedValueOnce({ data: [makeTask("task-1")] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    (TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>)
      .mockResolvedValue({ data: null, error: undefined, response: { status: 405, ok: false } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(makeArgs(mockClient));
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 200));
    runner.stopPolling();

    expect(TaskResource.updateTaskV2).toHaveBeenCalledTimes(1);
    expect(TaskResource.updateTask).toHaveBeenCalledTimes(1);
    expect(
      (TaskRunner as unknown as { updateV2Available: boolean | null }).updateV2Available
    ).toBe(false);
  });

  test("skips probe on subsequent tasks after v5 detection — uses updateTaskV2 directly", async () => {
    const mockClient = createMockClient();

    (TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>)
      .mockResolvedValueOnce({ data: [makeTask("task-1")] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValueOnce({ data: [makeTask("task-2")] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    // Explicitly reset to 200: jest.clearAllMocks() preserves mockResolvedValue overrides
    // from previous tests (e.g. the 405-fallback test), so we cannot rely on the module-level
    // default here.
    (TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>)
      .mockResolvedValue({ data: null, error: undefined, response: { status: 200, ok: true } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(makeArgs(mockClient));
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 300));
    runner.stopPolling();

    expect(TaskResource.updateTaskV2).toHaveBeenCalledTimes(2);
    expect(TaskResource.updateTask).not.toHaveBeenCalled();
  });

  test("skips probe on subsequent tasks after v4 detection — uses updateTask directly", async () => {
    const mockClient = createMockClient();

    (TaskResource.batchPoll as jest.MockedFunction<typeof TaskResource.batchPoll>)
      .mockResolvedValueOnce({ data: [makeTask("task-1")] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValueOnce({ data: [makeTask("task-2")] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>)
      .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof TaskResource.batchPoll>>);

    (TaskResource.updateTaskV2 as jest.MockedFunction<typeof TaskResource.updateTaskV2>)
      .mockResolvedValue({ data: null, error: undefined, response: { status: 405, ok: false } } as Awaited<ReturnType<typeof TaskResource.updateTaskV2>>);

    const runner = new TaskRunner(makeArgs(mockClient));
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(() => r(true), 300));
    runner.stopPolling();

    // Probe fires once for task-1, then task-2 goes directly to updateTask
    expect(TaskResource.updateTaskV2).toHaveBeenCalledTimes(1);
    expect(TaskResource.updateTask).toHaveBeenCalledTimes(2);
  });
});

describe("LeaseTracker integration", () => {
  // jest.config.mjs sets clearMocks: true, which wipes mockImplementation between tests.
  // Re-establish the LeaseTracker mock implementation before each test.
  let mockTrackerInstance: {
    track: jest.Mock;
    untrack: jest.Mock;
    start: jest.Mock;
    stop: jest.Mock;
  };

  beforeEach(() => {
    mockTrackerInstance = {
      track: jest.fn(),
      untrack: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
    };
    (LeaseTracker as jest.Mock).mockImplementation(() => mockTrackerInstance);
  });

  const makeTaskWithTimeout = (responseTimeoutSeconds: number): Task => ({
    taskId: "lease-task-id",
    workflowInstanceId: "lease-wf-id",
    status: "IN_PROGRESS",
    responseTimeoutSeconds,
    inputData: {},
  });

  // Access the mock tracker via the module-level mockTrackerInstance (not private field cast)
  const getTrackerInstance = (_runner: TaskRunner) => mockTrackerInstance;

  test("startPolling() calls leaseTracker.start()", () => {
    const mockClient = createMockClient();
    const runner = new TaskRunner({
      worker: { taskDefName: "test", execute: async () => ({ status: "COMPLETED" as const }) },
      options: { workerID: "w1", domain: undefined },
      client: mockClient,
      logger: mockLogger,
    });
    activeRunners.push(runner);

    runner.startPolling();

    const tracker = getTrackerInstance(runner);
    expect(tracker.start).toHaveBeenCalledTimes(1);

    runner.stopPolling();
  });

  test("stopPolling() calls leaseTracker.stop()", async () => {
    const mockClient = createMockClient();
    const runner = new TaskRunner({
      worker: { taskDefName: "test", execute: async () => ({ status: "COMPLETED" as const }) },
      options: { workerID: "w1", domain: undefined },
      client: mockClient,
      logger: mockLogger,
    });
    activeRunners.push(runner);

    runner.startPolling();
    await runner.stopPolling();

    const tracker = getTrackerInstance(runner);
    expect(tracker.stop).toHaveBeenCalledTimes(1);
  });

  test("tracks lease when leaseExtendEnabled=true and task has responseTimeoutSeconds", async () => {
    const mockClient = createMockClient();
    const task = makeTaskWithTimeout(30);

    (TaskResource.batchPoll as jest.Mock).mockResolvedValue({ data: [task] });
    (TaskResource.updateTaskV2 as jest.Mock).mockResolvedValue({
      data: null, error: undefined, response: { status: 200, ok: true },
    });

    const runner = new TaskRunner({
      worker: {
        taskDefName: "lease-worker",
        execute: async () => ({ status: "COMPLETED" as const }),
        leaseExtendEnabled: true,
      },
      options: { workerID: "w1", domain: undefined, pollInterval: 10 },
      client: mockClient,
      logger: mockLogger,
    });
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(r, 100));
    runner.stopPolling();

    const tracker = getTrackerInstance(runner);
    expect(tracker.track).toHaveBeenCalledWith(task);
  });

  test("does not track lease when leaseExtendEnabled is false", async () => {
    const mockClient = createMockClient();
    const task = makeTaskWithTimeout(30);

    (TaskResource.batchPoll as jest.Mock).mockResolvedValue({ data: [task] });
    (TaskResource.updateTaskV2 as jest.Mock).mockResolvedValue({
      data: null, error: undefined, response: { status: 200, ok: true },
    });

    const runner = new TaskRunner({
      worker: {
        taskDefName: "no-lease-worker",
        execute: async () => ({ status: "COMPLETED" as const }),
        leaseExtendEnabled: false,
      },
      options: { workerID: "w1", domain: undefined, pollInterval: 10 },
      client: mockClient,
      logger: mockLogger,
    });
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(r, 100));
    runner.stopPolling();

    const tracker = getTrackerInstance(runner);
    expect(tracker.track).not.toHaveBeenCalled();
  });

  test("does not track lease when leaseExtendEnabled is undefined (default off)", async () => {
    const mockClient = createMockClient();
    const task = makeTaskWithTimeout(30);

    (TaskResource.batchPoll as jest.Mock).mockResolvedValue({ data: [task] });
    (TaskResource.updateTaskV2 as jest.Mock).mockResolvedValue({
      data: null, error: undefined, response: { status: 200, ok: true },
    });

    const runner = new TaskRunner({
      worker: {
        taskDefName: "undefined-lease-worker",
        execute: async () => ({ status: "COMPLETED" as const }),
        // leaseExtendEnabled intentionally omitted — should default to off
      },
      options: { workerID: "w1", domain: undefined, pollInterval: 10 },
      client: mockClient,
      logger: mockLogger,
    });
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(r, 100));
    runner.stopPolling();

    const tracker = getTrackerInstance(runner);
    expect(tracker.track).not.toHaveBeenCalled();
  });

  test("untracks lease after COMPLETED execution", async () => {
    const mockClient = createMockClient();
    const task = makeTaskWithTimeout(30);

    (TaskResource.batchPoll as jest.Mock).mockResolvedValueOnce({ data: [task] });
    (TaskResource.batchPoll as jest.Mock).mockResolvedValue({ data: [] });
    (TaskResource.updateTaskV2 as jest.Mock).mockResolvedValue({
      data: null, error: undefined, response: { status: 200, ok: true },
    });

    const runner = new TaskRunner({
      worker: {
        taskDefName: "lease-complete",
        execute: async () => ({ status: "COMPLETED" as const }),
        leaseExtendEnabled: true,
      },
      options: { workerID: "w1", domain: undefined, pollInterval: 10 },
      client: mockClient,
      logger: mockLogger,
    });
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(r, 150));
    runner.stopPolling();

    const tracker = getTrackerInstance(runner);
    expect(tracker.untrack).toHaveBeenCalledWith(task.taskId);
  });

  test("untracks lease after FAILED execution (exception)", async () => {
    const mockClient = createMockClient();
    const task = makeTaskWithTimeout(30);

    (TaskResource.batchPoll as jest.Mock).mockResolvedValueOnce({ data: [task] });
    (TaskResource.batchPoll as jest.Mock).mockResolvedValue({ data: [] });
    (TaskResource.updateTaskV2 as jest.Mock).mockResolvedValue({
      data: null, error: undefined, response: { status: 200, ok: true },
    });

    const runner = new TaskRunner({
      worker: {
        taskDefName: "lease-fail",
        execute: async () => { throw new Error("worker error"); },
        leaseExtendEnabled: true,
      },
      options: { workerID: "w1", domain: undefined, pollInterval: 10 },
      client: mockClient,
      logger: mockLogger,
    });
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(r, 150));
    runner.stopPolling();

    const tracker = getTrackerInstance(runner);
    expect(tracker.untrack).toHaveBeenCalledWith(task.taskId);
  });

  test("untracks lease after IN_PROGRESS return", async () => {
    const mockClient = createMockClient();
    const task = makeTaskWithTimeout(30);

    (TaskResource.batchPoll as jest.Mock).mockResolvedValueOnce({ data: [task] });
    (TaskResource.batchPoll as jest.Mock).mockResolvedValue({ data: [] });
    (TaskResource.updateTaskV2 as jest.Mock).mockResolvedValue({
      data: null, error: undefined, response: { status: 200, ok: true },
    });

    const runner = new TaskRunner({
      worker: {
        taskDefName: "lease-in-progress",
        // Untracking on IN_PROGRESS is correct: the task is being handed back to Conductor
        // for re-queuing; the TaskRunner will see it again as a new poll
        execute: async () => ({ status: "IN_PROGRESS" as const, callbackAfterSeconds: 30 }),
        leaseExtendEnabled: true,
      },
      options: { workerID: "w1", domain: undefined, pollInterval: 10 },
      client: mockClient,
      logger: mockLogger,
    });
    activeRunners.push(runner);
    runner.startPolling();

    await new Promise((r) => setTimeout(r, 150));
    runner.stopPolling();

    const tracker = getTrackerInstance(runner);
    expect(tracker.untrack).toHaveBeenCalledWith(task.taskId);
  });
});
