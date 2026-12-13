---
okf_version: "0.3"
title: Spec v0.3 root keys fixture
description: Fixture bundle whose root index.md uses the v0.3 bundle metadata keys.
license: CC-BY-4.0
owner: acme-docs
x-acme-owner: team:acme-docs
x-acme-review-cycle: quarterly
---

# Spec v0.3 root keys fixture

Bundle-root `index.md` carrying the OKF v0.3 bundle metadata of section 8.1
(`okf_version`, `title`, `description`, `license`) plus extension keys
(section 4.1: any key the spec does not define, so `owner` is one and the
two keys in the recommended `x-<producer>-<name>` form are others): a
frontmatter block `reserved-files-bare` accepts under v0.3 but not under
v0.2.

- [Concept](concept.md)
- [Sub index](sub/index.md)
