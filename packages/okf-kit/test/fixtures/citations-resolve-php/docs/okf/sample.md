---
type: reference
title: Fixture doc for okf-citations-resolve PHP and Drupal targets, the PHPUnit test-block grammar and the twig and phpx notices
sources:
  - web/modules/custom/mymodule/src/Example.php
  - web/modules/custom/mymodule/src/foo.test.php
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

Under `--require-anchors` a full range running from one test method into the next straddles a block: `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:17-21`, and so does a range beginning on the line directly above a marked method's attribute line, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:183-187`, while the whole-method `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:17-19` and the class-level range `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:8-26` (every method head inside it is nested deeper than its start line) do not.

Each Drupal module-file extension is a closing-brace target too, so a citation of one starting on its lone closing `}` line is flagged, exactly like the `.php` one above: `web/modules/custom/mymodule/mymodule.module:9`, `web/modules/custom/mymodule/mymodule.install:9`, `web/modules/custom/mymodule/mymodule.inc:9`, `web/themes/custom/mytheme/mytheme.theme:9`, `web/themes/custom/mytheme/mytheme.profile:9`.

Every modifier form of a test-method head, and the bare form with no modifier at all, is a head, so a short-form range over each whole method is clean: `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:32-34`, and :32-34, and :36-38, and :40-42, and :44-46.

A method whose closing line carries a trailing comment (`} // end`) does not close on a line that is exactly `}`, so a short-form range ending on it is a drift notice: `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:48-50`, and :48-50.

A lower-case `.test.php` file is not the PHPUnit `*Test.php` convention, so it never gets the test grammar and a short-form range starting on its ordinary method line stays clean: `web/modules/custom/mymodule/src/foo.test.php:9-11`, and :9-11.

A PHPUnit test method that PHPUnit treats as a test because it carries a `Test` attribute or an `@test` docblock tag is a head whatever it is named, and its head line is the `function` line, so a short-form range over each whole marked method is clean: the attribute on the head line, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:52-54`, and :52-54; the attribute on the line above, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:57-59`, and :57-59; a fully qualified attribute, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:62-64`, and :62-64; a grouped attribute, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:67-69`, and :67-69; an attribute with a docblock between it and the head, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:75-77`, and :75-77; an `@test` docblock, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:84-86`, and :84-86; an `@test` docblock with an attribute line between it and the head, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:92-94`, and :92-94; a blank line between the attribute and the head, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:155-157`, and :155-157; a `]` inside a string of the attribute line above, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:160-162`, and :160-162.

Everything that is not such a marker stays a non-head, so a short-form range starting on the `function` line of each of these is drift: a `#[TestDox]` attribute `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:97-99`, and :97-99; a `#[TestWith]` attribute `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:102-104`, and :102-104; a `#[Depends]` attribute `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:107-109`, and :107-109; a `#[Group('test')]` attribute `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:112-114`, and :112-114; a `// @test` line comment `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:117-119`, and :117-119; an `@test` in a plain block comment `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:124-126`, and :124-126; an `@testdox` tag `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:131-133`, and :131-133; a marker separated from the method by a property line `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:138-140`, and :138-140; a multi-line attribute, which is not followed (a documented limit) `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:144-146`, and :144-146; a `Test` name inside another attribute's arguments `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:149-151`, and :149-151; a look-alike `#[SmokeTest]` attribute `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:165-167`, and :165-167; a one-line `#[Test]` property directly above the method `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:170-172`, and :170-172; a `# @test` line comment `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:175-177`, and :175-177; a one-line `#[Test]` constant directly above the method `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:180-182`, and :180-182.

The head line is the `function` line, so a short-form range starting on the attribute line or on the docblock line of a marked method is drift: `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:56-59`, and :56-59, and `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:79-86`, and :79-86.

Under `--require-anchors` a full range running from a marked method into the next marked method straddles a block, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:57-62`, while the whole marked method `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:57-59` does not.

A full range may begin on the marker lines of its own method, so under `--require-anchors` the whole marked method from its attribute line, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:56-59`, from its docblock line, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:79-86`, from an attribute line with a blank line before the head, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:153-157`, and the class-level range `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:8-184` do not straddle, while a range that starts on the attribute line of one marked method and runs into the next marked method, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:56-62`, or starts on a docblock line and runs into the following marked method, `web/modules/custom/mymodule/tests/src/Functional/ExampleTest.php:79-94`, does.
