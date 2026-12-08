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

  #[Test]
  public function attributeAbove(): void {
    $this->assertSame('hello', 'hello');
  }

  #[\PHPUnit\Framework\Attributes\Test]
  public function qualifiedAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  #[DataProvider('p'), Test]
  public function groupedAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Test]
  /**
   * Docblock between the attribute and the head.
   */
  public function attributeThenDocblock(): void {
    $this->assertSame('hello', 'hello');
  }

  /**
   * Tagged by the docblock.
   *
   * @test
   */
  public function docblockTag(): void {
    $this->assertSame('hello', 'hello');
  }

  /**
   * @test
   */
  #[DataProvider('p')]
  public function docblockTagThenAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  #[TestDox('described')]
  public function doxAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  #[TestWith(['a'])]
  public function withAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Depends('testGreeting')]
  public function dependsAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Group('test')]
  public function groupAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  // @test
  public function lineComment(): void {
    $this->assertSame('hello', 'hello');
  }

  /*
   * @test
   */
  public function plainBlockComment(): void {
    $this->assertSame('hello', 'hello');
  }

  /**
   * @testdox Described.
   */
  public function doxTag(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Test]
  private int $marked = 0;

  public function afterProperty(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Test(
  )]
  public function multiLineAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Foo(1, Test, 2)]
  public function nestedElement(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Test]

  public function blankAfterMarker(): void {
    $this->assertSame('hello', 'hello');
  }

  #[TestDox('a]b'), Test]
  public function bracketInString(): void {
    $this->assertSame('hello', 'hello');
  }

  #[SmokeTest]
  public function lookAlikeAttribute(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Test] private int $y = 0;
  public function afterOneLineProperty(): void {
    $this->assertSame('hello', 'hello');
  }

  # @test
  public function hashComment(): void {
    $this->assertSame('hello', 'hello');
  }

  #[Test] const X = 1;
  public function afterConstant(): void {
    $this->assertSame('hello', 'hello');
  }
  private int $z = 0;
  #[Test]
  public function adjacentMarked(): void {
    $this->assertSame('hello', 'hello');
  }

}
