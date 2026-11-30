package com.junglegaming.wagering;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@EnableScheduling
public class WageringProcessorApplication {

	public static void main(String[] args) {
		SpringApplication.run(WageringProcessorApplication.class, args);
	}

}
