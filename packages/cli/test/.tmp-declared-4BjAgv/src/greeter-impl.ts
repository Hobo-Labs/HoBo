export let Greeter: unknown;
({ Greeter = @trainable class {
  greet(): string {
    return "hi";
  }
} } = {});
