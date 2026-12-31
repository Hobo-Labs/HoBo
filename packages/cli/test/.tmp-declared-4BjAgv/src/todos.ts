
@trainable
export class Todos {
  @intent("List all todos")
  list(): string[] {
    return [];
  }
}
