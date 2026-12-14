# 何时 Mock 与可测性边界设计

只在**系统外部边界**使用 Mock：
- 外部第三方 API（支付、邮件、LLM 等）
- 数据库（优先使用内存库/临时测试库，必要时再 Mock）
- 时间与随机数
- 文件系统（优先临时目录 `mkdtemp`，必要时再 Mock）

**不要 Mock**：
- 你自己编写的类、函数与内部模块
- 模块内部协作者
- 任何由本仓库完全掌控的逻辑

## 面向边界的可测性设计

### 1. 依赖注入而非内部硬编码实例化

```ts
// 易于测试：边界依赖从外部传入
function processPayment(order: Order, paymentClient: PaymentClient) {
  return paymentClient.charge(order.total);
}

// 难以测试：内部写死外部客户端与环境变量
function processPayment(order: Order) {
  const client = new StripeClient(process.env.STRIPE_KEY);
  return client.charge(order.total);
}
```

### 2. 偏好具名 SDK 接口，避免万能通用 `fetch`

```ts
// GOOD：每个操作独立具名、返回结构单一、类型安全
const api = {
  getUser: (id: string) => fetch(`/users/${id}`),
  getOrders: (userId: string) => fetch(`/users/${userId}/orders`),
  createOrder: (data: CreateOrderInput) =>
    fetch("/orders", { method: "POST", body: JSON.stringify(data) }),
};

// BAD：测试里必须在 Mock 内写一堆 if/switch 路由分支
const api = {
  fetch: (endpoint: string, options?: RequestInit) => fetch(endpoint, options),
};
```
