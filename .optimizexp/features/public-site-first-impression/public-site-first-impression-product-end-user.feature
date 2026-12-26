@optimizexp @ux @persona:product-end-user @interface:web
Feature: Public site first impression

  Scenario: A visitor understands what HoBo does
    When I open the public site
    Then the public site title contains "HoBo"
    And the public site introduction contains "healthy cloud provider"
    And the public site introduction contains "fits your budget"

  Scenario: A visitor can reach the getting-started guide
    When I open the public site
    Then the public site next action is "Run locally"
    And the next action leads to the getting-started guide
