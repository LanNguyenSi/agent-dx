---
type: reference
title: Fixture doc for okf-citations-resolve PHP and Drupal targets, the PHPUnit test-block grammar and the twig and phpx notices
sources:
  - web/modules/custom/mymodule/src/Example.php
  - web/modules/custom/mymodule/mymodule.module
  - web/modules/custom/mymodule/mymodule.install
  - web/modules/custom/mymodule/mymodule.inc
  - web/themes/custom/mytheme/mytheme.theme
  - web/themes/custom/mytheme/mytheme.profile
  - web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php
---

# Sample

A correct `.php` range on real content, no finding: `web/modules/custom/mymodule/src/Example.php:13-16`.

An anchored `.php` citation whose needle sits on the cited line: `web/modules/custom/mymodule/src/Example.php:13-16#"needle in greeting"`.

The same range with the anchor on its last content line, clean under `--require-anchors` too: `web/modules/custom/mymodule/src/Example.php:13-16#"return 'hello';"`.

A `.php` range whose end line is wrong (past EOF) fails like a `.ts` one: `web/modules/custom/mymodule/src/Example.php:13-999`.

A `.php` anchor that sits outside the cited range fails like a `.ts` one: `web/modules/custom/mymodule/src/Example.php:12-13#"needle in greeting"`.

A `.php` citation starting on a lone `}` line is flagged like a `.go` one: `web/modules/custom/mymodule/src/Example.php:16`.

A `.php` range ending on the class's closing brace (normal, not drift): `web/modules/custom/mymodule/src/Example.php:8-18`.

A missing `.php` file is reported as missing: `web/modules/custom/mymodule/src/Missing.php:5`.

Each Drupal module-file extension resolves, no notice: `web/modules/custom/mymodule/mymodule.module:6-9`, `web/modules/custom/mymodule/mymodule.install:6-9`, `web/modules/custom/mymodule/mymodule.inc:6-9`, `web/themes/custom/mytheme/mytheme.theme:6-9`, `web/themes/custom/mytheme/mytheme.profile:6-9`.

Anchored Drupal-extension citations, needle on the cited line: `web/modules/custom/mymodule/mymodule.module:6-9#"needle in mymodule_help"`, `web/modules/custom/mymodule/mymodule.install:6-9#"needle in mymodule_install"`, `web/modules/custom/mymodule/mymodule.inc:6-9#"needle in mymodule_counter"`, `web/themes/custom/mytheme/mytheme.theme:6-9#"needle in mytheme_preprocess_page"`, `web/themes/custom/mytheme/mytheme.profile:6-9#"needle in mytheme_install_tasks"`.

Each Drupal module-file extension is CHECKED, not merely collected: a wrong end line is reported for every one of them: `web/modules/custom/mymodule/mymodule.module:6-999`, `web/modules/custom/mymodule/mymodule.install:6-999`, `web/modules/custom/mymodule/mymodule.inc:6-999`, `web/themes/custom/mytheme/mytheme.theme:6-999`, `web/themes/custom/mytheme/mytheme.profile:6-999`.

Drupal template files stay out of scope: `web/themes/custom/mytheme/templates/page.twig:3` is one notice, and so is the directory-less range form `foo.twig:3-4`.

`.phpx` is not `.php`: `web/modules/custom/mymodule/src/foo.phpx:3` is one notice, and so is the directory-less range form `foo.phpx:3-4`.

Extension look-alikes that are NOT PHP, each one notice for its own extension: `web/modules/custom/mymodule/src/foo.phpt:3` (`.phpt`), `web/modules/custom/mymodule/src/foo.php.bak:3` (`.bak`), `web/modules/custom/mymodule/mymodule.include:3` (`.include`), `web/themes/custom/mytheme/mytheme.themes:3` (`.themes`).

PHPUnit test files get PHP's own head and closing grammar, held to the whole-block rule by short-form ranges: `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:17-19`, and :17-19, and :18-19, and :17-18, and :21-25, and :21-26, and :13-15, and :28-30.

A non-test `.php` target is never held to that grammar, so a short-form range starting on an ordinary method head is clean: `web/modules/custom/mymodule/src/Example.php:13-16`, and :13-16.

Under `--require-anchors` a full range running from one test method into the next straddles a block: `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:17-21`, while the whole-method `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:17-19` and the class-level range `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:8-26` (every method head inside it is nested deeper than its start line) do not.
