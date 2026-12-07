<?php

namespace Drupal\Tests\mymodule\Functional;

/**
 * Tests the example service.
 */
class ExampleTest {

  /**
   * {@inheritdoc}
   */
  protected function setUp(): void {
    parent::setUp();
  }

  public function testGreeting(): void {
    $this->assertSame('hello', 'hello');
  }

  public function testGreetingIsStable(): void {
    if (TRUE) {
      // needle in testGreetingIsStable
      $this->assertSame('hello', 'hello');
    }
  }

  public static function providerGreeting(): array {
    return [];
  }

  public static function testA(): void {
    $this->assertSame('hello', 'hello');
  }

  final public function testB(): void {
    $this->assertSame('hello', 'hello');
  }

  protected function testC(): void {
    $this->assertSame('hello', 'hello');
  }

  function testD(): void {
    $this->assertSame('hello', 'hello');
  }

  public function testCommentedClose(): void {
    $this->assertSame('hello', 'hello');
  } // end

  #[Test] public function itWorks(): void {
    $this->assertSame('hello', 'hello');
  }

}
