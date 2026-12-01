# Third party notices

## TencentDB-Agent-Memory Scene Block format

`host/scene-format.js` adapts the Scene Block parser and formatter from
TencentDB-Agent-Memory v2.0.3, released under the MIT License. The DSH adapter
uses that text format for a read-only view over existing DSH memory records;
it does not import Tencent's storage or index as a second authority.

Source: <https://github.com/TencentCloud/TencentDB-Agent-Memory/blob/v2.0.3/MemoryCore/src/core/scene/scene-format.ts>

Tencent is pleased to support the open source community by making TencentDB Agent Memory available.

Copyright (C) 2026 Tencent. All rights reserved.

TencentDB Agent Memory is licensed under the MIT.

Terms of the MIT:
--------------------------------------------------------------------
Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## YAML parser

`vendor/yaml/parse.cjs` is the `parse` export from the Node distribution
of [yaml 2.9.1](https://www.npmjs.com/package/yaml/v/2.9.1), bundled as
CommonJS for Node 22 with esbuild 0.27.1. The plugin reads Obsidian frontmatter
without fetching a package during installation. The original ISC License
is included at `vendor/yaml/LICENSE.txt`.
