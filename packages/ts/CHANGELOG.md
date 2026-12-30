## 0.1.5 (2026-12-30)

### 🚀 Features

- hold a connection open after its reply until the client closes it ([294c40f](https://github.com/assetcorp/uhttp/commit/294c40f))

### 🩹 Fixes

- **reply:** send a whole long reply during an upload and keep small replies fast ([2fd9014](https://github.com/assetcorp/uhttp/commit/2fd9014))
- **stream:** send whole replies to clients that pause ([5079669](https://github.com/assetcorp/uhttp/commit/5079669))
- **skills:** describe the product without install or run steps ([141a668](https://github.com/assetcorp/uhttp/commit/141a668))

### 🔥 Performance

- **stream:** send long replies and streams with less processor time ([40802d9](https://github.com/assetcorp/uhttp/commit/40802d9))

### ❤️ Thank You

- assetcorp @assetcorp

## 0.1.4 (2026-12-12)

### 🩹 Fixes

- **body:** keep uploads open while the handler reads queued chunks ([745841a](https://github.com/assetcorp/uhttp/commit/745841a))

### ❤️ Thank You

- assetcorp @assetcorp

## 0.1.3 (2026-12-04)

### 🚀 Features

- **server:** close HTTP connections after each response on request ([1475b79](https://github.com/assetcorp/uhttp/commit/1475b79))

### 🩹 Fixes

- **server:** deliver the first reply before retiring the connection ([e21585b](https://github.com/assetcorp/uhttp/commit/e21585b))
- **deps:** update vulnerable tooling and group security fixes ([1cc5a40](https://github.com/assetcorp/uhttp/commit/1cc5a40))

### ❤️ Thank You

- assetcorp @assetcorp

## 0.1.2 (2026-11-05)

### 🚀 Features

- **websocket:** let a route accept every origin or decide each origin in a function ([d4b0494](https://github.com/assetcorp/uhttp/commit/d4b0494))

### ❤️ Thank You

- assetcorp

## 0.1.1 (2026-10-21)

### 🚀 Features

- measure benchmarks with and without request pipelining ([63cead8](https://github.com/assetcorp/uhttp/commit/63cead8))

### 🔥 Performance

- speed up middleware routes and whole-body uploads ([6696eca](https://github.com/assetcorp/uhttp/commit/6696eca))
- copy the request lazily on routes without middleware ([040a21d](https://github.com/assetcorp/uhttp/commit/040a21d))

### ❤️ Thank You

- assetcorp

## 0.1.0 (2026-10-19)

### 🚀 Features

- run middleware before functions without next ([8bed47b](https://github.com/assetcorp/uhttp/commit/8bed47b))
- publish prereleases to npm and add the benchmark suite ([e90c46e](https://github.com/assetcorp/uhttp/commit/e90c46e))
- add ten optional middleware, each with a separate entry point ([a60ebee](https://github.com/assetcorp/uhttp/commit/a60ebee))
- stop worker threads that take too long to build their app ([e33088a](https://github.com/assetcorp/uhttp/commit/e33088a))
- serve HTTPS, reload certificates, and close servers gracefully ([8ece409](https://github.com/assetcorp/uhttp/commit/8ece409))
- serve WebSockets, worker threads, and pub/sub ([9a5900c](https://github.com/assetcorp/uhttp/commit/9a5900c))
- read the query string and content type on first use ([dfc3ae5](https://github.com/assetcorp/uhttp/commit/dfc3ae5))
- add request bodies, validation, and uploads ([6a26389](https://github.com/assetcorp/uhttp/commit/6a26389))
- add routing, middleware, and responses to the app ([6edaa96](https://github.com/assetcorp/uhttp/commit/6edaa96))
- add the uhttp package with speed checks ([3f0c8fb](https://github.com/assetcorp/uhttp/commit/3f0c8fb))

### 🩹 Fixes

- reject non-function before and handle in middleware ([3a56937](https://github.com/assetcorp/uhttp/commit/3a56937))
- wait for non-native thenables returned by before ([dea734c](https://github.com/assetcorp/uhttp/commit/dea734c))
- run the publish step as a dry run instead of skipping it ([9e322d2](https://github.com/assetcorp/uhttp/commit/9e322d2))
- count new keys when the rate-limit store is full ([831ab64](https://github.com/assetcorp/uhttp/commit/831ab64))
- close the connection after a 413 even when the handler catches it ([7afbff5](https://github.com/assetcorp/uhttp/commit/7afbff5))
- close the connection after a 413 for an oversized body ([814f552](https://github.com/assetcorp/uhttp/commit/814f552))
- close the connection after a rejected request body ([69ba772](https://github.com/assetcorp/uhttp/commit/69ba772))
- discard a rejected request body and keep the connection open ([046a079](https://github.com/assetcorp/uhttp/commit/046a079))
- drop headers of a reply that a later error reply replaces ([53494c4](https://github.com/assetcorp/uhttp/commit/53494c4))
- bound speed-guard startup fetch and fail on body mismatch ([4c7f61f](https://github.com/assetcorp/uhttp/commit/4c7f61f))

### ❤️ Thank You

- assetcorp