
@trainable
export declare class Greeter {
  @intent("Greet a person by name")
  @returns("A greeting")
  greet(
    @description("Who to greet")
    name?: string,
  ): string;
}
