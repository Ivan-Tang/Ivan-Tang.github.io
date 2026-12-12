---
layout: single
title: "本地加密数据库归档的一次观察：页格式、密钥派生与验证"
date: 2026-12-12 21:00:00 +0800
author_profile: true
categories: blog
tags: [sqlite, sqlcipher, encryption, debugging, macos]
excerpt: "记录一次本地 SQLCipher 4 数据库的归档实验：页布局、两条 PBKDF2 派生路径，以及用 page-1 HMAC 验证候选密钥的方法。"
sitemap: false
---

## 背景

桌面即时通讯客户端通常会把聊天记录存在本地 SQLite 数据库中，并使用 SQLCipher 4 加密。不同版本对密钥的管理方式差别很大：

- 较早的版本会把明文密钥缓存在进程内存里，形式类似 `x'<key><salt>'`；
- 较新的版本不再保留明文密钥，SQLCipher 相关符号也被剥离，只在打开数据库时短暂经过密钥派生函数。

这带来一个有意思的问题：**在不修改原应用、不关闭 SIP 的前提下，能否只通过观察进程的密钥派生边界，恢复出每个数据库的密钥？**

本文记录一次这样的实验，重点在页格式和派生参数，而不是工具本身。

## 一、SQLCipher 4 的页布局

实验对象使用 SQLCipher 4，参数为：

- AES-256-CBC
- HMAC-SHA512
- page size 4096
- reserve 80 字节

reserve 的 80 字节由两部分组成：

- IV：16 字节
- HMAC：64 字节

因此单个页面的布局是：

```text
page 1:   salt(16) | ciphertext(4000) | IV(16) | HMAC(64)
page N:   ciphertext(4016)        | IV(16) | HMAC(64)
```

第一页比较特殊：开头 16 字节是数据库 salt，不参与加密；密文从偏移 16 开始。其余页面的密文从偏移 0 开始。

解密时：

- 第 1 页：解密 `page[16:4016]`，前面补 `SQLite format 3\0` 头；
- 其他页：解密 `page[0:4016]`；
- 解密结果后面补 80 字节零，保持页大小不变。

## 二、两条密钥派生路径

观察 `CCKeyDerivationPBKDF` 的调用，可以看到两种形态。

### 1. 主密钥 → 数据库密钥（256000 轮）

$$
\text{enc\_key} = \mathrm{PBKDF2\text{-}HMAC\text{-}SHA512}(\text{master},\ \text{salt},\ 256000,\ 32)
$$

参数形状：

- password：32 字节主密钥
- salt：数据库头 16 字节
- PRF：SHA-512
- rounds：256000
- 输出：32 字节

也就是说，同一个主密钥配合每个数据库自己的 salt，派生出该库的 `enc_key`。

### 2. 数据库密钥 → HMAC 密钥（2 轮）

SQLCipher 还需要一个单独的 HMAC 密钥来校验页面：

$$
\text{mac\_salt} = \text{salt} \oplus 0x3a
$$

$$
\text{mac\_key} = \mathrm{PBKDF2\text{-}HMAC\text{-}SHA512}(\text{enc\_key},\ \text{mac\_salt},\ 2,\ 32)
$$

这条路径的输入本身就是该库的 `enc_key`，迭代只有 2 轮。

这个细节很关键：**只要在 `CCKeyDerivationPBKDF` 入口观察，就能同时看到主密钥和逐库密钥两条路径**，而不需要在每次 AES 页解密时都停下来。

## 三、用 page-1 HMAC 做验证

抓到候选密钥后，不能假设它一定属于某个数据库。可靠的验证方式是计算第一页的 HMAC：

$$
\text{mac\_key} = \mathrm{PBKDF2\text{-}HMAC\text{-}SHA512}(\text{candidate},\ \text{salt} \oplus 0x3a,\ 2,\ 32)
$$

$$
\text{tag} = \mathrm{HMAC\text{-}SHA512}\big(\text{mac\_key},\ \text{page}_1[16:4032] \parallel \mathrm{LE32}(1)\big)
$$

将 `tag` 与页面末尾的 64 字节比较。匹配成功，基本可以确定该候选密钥属于这个数据库。

这个方法有几个好处：

- 不需要先解密整页；
- 对错误候选的误判概率极低；
- 可以用它反向确认“某个主密钥 + 某个 salt”是否对应真实数据库。

## 四、实验方法（概念层面）

实验的基本思路是：

1. 正常退出原客户端；
2. 复制一份客户端到临时目录；
3. **只对副本**做 ad-hoc 重签，原应用保持不变；
4. 用 lldb 启动副本，在密钥派生函数入口设置断点；
5. 在副本中完成登录，让客户端打开各个数据库；
6. 读取断点处的寄存器参数，记录候选密钥；
7. 用 page-1 HMAC 逐库验证；
8. 关闭副本，重新打开原版客户端。

在 arm64 上，`CCKeyDerivationPBKDF` 的参数位于：

| 寄存器 | 含义 |
|---|---|
| `x1` | password 指针 |
| `x2` | password 长度 |
| `x3` | salt 指针 |
| `x4` | salt 长度 |
| `x5` | PRF |
| `x6` | 迭代轮数 |

只接受符合形状的调用：`salt_len = 16`、`prf = SHA-512`、`rounds ∈ {2, 256000}`，其余调用直接放行。

## 五、为什么不在 AES 边界抓

一种更直接的想法是 hook `CCCrypt`。在页解密时，32 字节 `enc_key` 确实会经过这个函数。

但实验发现两个问题：

1. **频率太高**。每个数据库有数万页，每解密一页都会命中一次断点。一个 100MB 的库就对应几万次暂停。
2. **容易卡死**。高频断点会让调试器自身的事件循环过载，客户端可能长时间停住，甚至在 detach 时退出。

相比之下，`CCKeyDerivationPBKDF` 在每个数据库打开时只调用一两次。一次实验中，32 个数据库总共只有约 94 次调用，其中约 56 次与已知 salt 匹配。整个抓取过程在 20 秒左右完成，客户端没有明显卡顿。

这也是“在密钥派生边界观察”比“在加密原语边界观察”更稳的原因。

## 六、一次实验的观察结果

在一次 macOS / Apple Silicon 环境的实验中：

- 数据库数量：32
- PBKDF2 调用：约 94 次
- 匹配 salt 的调用：约 56 次
- 成功验证的数据库：32/32
- 耗时：约 20 秒

另一个有意思的交叉验证是：

> 在 `CCKeyDerivationPBKDF` 边界恢复出的 32 个 `enc_key`，与在 `CCCrypt` 边界观察到的 32 个 `enc_key` 逐字节完全一致。

这说明两条路径观察到的确实是同一组密钥，只是观察位置不同、代价不同。

## 七、小结

本次观察的结论可以概括为三点：

1. SQLCipher 4 的页格式和 page-1 HMAC 足以作为密钥验证的可靠 oracle；
2. 新版客户端虽然不再把密钥常驻内存，但密钥派生边界仍然可以被观察；
3. 选择 `CCKeyDerivationPBKDF` 而不是 `CCCrypt`，可以把断点频率从“每页一次”降到“每库一两次”，显著提升稳定性。
