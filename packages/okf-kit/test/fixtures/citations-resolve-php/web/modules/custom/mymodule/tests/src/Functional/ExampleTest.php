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

}
