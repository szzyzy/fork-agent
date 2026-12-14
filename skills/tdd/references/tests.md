# 好测试 vs 坏测试对照

## 好测试（集成风格 · 面向公共接口）

```ts
// GOOD：只验证调用方关心的可观测行为
test("有效购物车可以完成结账", async () => {
  const cart = createCart();
  cart.add(product);
  const result = await checkout(cart, paymentMethod);
  expect(result.status).toBe("confirmed");
});
```

特征：
- 验证用户或调用方真正关心的行为（WHAT，而非 HOW）
- 只通过公共接口交互，内部重构后依然稳定通过
- 每个测试聚焦一个逻辑断言

## 坏测试

### 1. 耦合内部实现细节

```ts
// BAD：Mock 内部协作者并断言内部调用方式
test("checkout calls paymentService.process", async () => {
  const mockPayment = mock(paymentService);
  await checkout(cart, payment);
  expect(mockPayment.process).toHaveBeenCalledWith(cart.total);
});
```

危险信号：Mock 内部协作者、测私有方法、断言调用次数/顺序、重构不改行为却导致测试报错。

### 2. 绕过接口走旁路验证

```ts
// BAD：绕过模块接口直接查底层数据库
test("createUser saves to database", async () => {
  await createUser({ name: "Alice" });
  const row = await db.query("SELECT * FROM users WHERE name = ?", ["Alice"]);
  expect(row).toBeDefined();
});

// GOOD：通过同一模块的公共接口验证
test("createUser 创建的用户可被查询到", async () => {
  const user = await createUser({ name: "Alice" });
  const retrieved = await getUser(user.id);
  expect(retrieved?.name).toBe("Alice");
});
```

### 3. 重言式断言（Tautological）

```ts
// BAD：用和实现一样的公式现算期望值，永远自圆其说
test("calculateTotal sums line items", () => {
  const items = [{ price: 10 }, { price: 5 }];
  const expected = items.reduce((sum, i) => sum + i.price, 0);
  expect(calculateTotal(items)).toBe(expected);
});

// GOOD：使用独立已知的字面量作为期望值
test("calculateTotal 正确汇总明细金额", () => {
  expect(calculateTotal([{ price: 10 }, { price: 5 }])).toBe(15);
});
```
